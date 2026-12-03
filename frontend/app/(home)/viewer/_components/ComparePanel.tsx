"use client";

/**
 * Compare two loaded models — two revisions of one building — element by
 * element, as on ifclite.com.
 *
 * The user picks the older model (A, base) and the newer one (B, head); each
 * worker fingerprints its own model and ifclite's diff engine pairs elements
 * by GlobalId (and, optionally, by content when a re-export minted new ones).
 * The viewport then shows B with what was added and modified coloured and
 * the rest ghosted, plus A's deleted elements. The panel lists the changes;
 * opening one lists what changed in it, value by value.
 *
 * Everything happens in the browser's workers; nothing is sent anywhere.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useQuery } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowUpDown, GitCompareArrows, Loader2, X } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { diffElementInfo, type ElementChange } from "@/lib/compare/element-diff";
import { useCompareStore, type CompareResult } from "@/lib/compare/store";
import { COMPARISON_COLOURS, entryRef } from "@/lib/compare/view";
import type { ComparisonEntry, ComparisonScope, ComparisonState } from "@/lib/ifc/types";
import { getActiveRenderer } from "@/lib/viewer/active-renderer";
import { getModelHandle } from "@/lib/viewer/loader";
import { useViewerStore } from "@/lib/viewer/store";
import { cn } from "@/lib/utils";

import { PanelHeader } from "./PanelHeader";

const STATES: ComparisonState[] = ["added", "modified", "deleted", "unchanged"];
const SCOPES: ComparisonScope[] = ["both", "data", "geometry"];

function Swatch({ state, className }: { state: ComparisonState; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-block h-2.5 w-2.5 shrink-0 rounded-sm",
        state === "unchanged" && "border-muted-foreground/60 border border-dashed",
        className,
      )}
      style={state === "unchanged" ? undefined : { backgroundColor: COMPARISON_COLOURS[state] }}
    />
  );
}

/** Select the element a row stands for and bring it into view. */
function showInViewer(entry: ComparisonEntry, result: CompareResult) {
  const ref = entryRef(entry, result.baseModelId, result.headModelId);
  if (!ref) return;
  useViewerStore.getState().select([ref]);
  // Twice: the selection must be drawn before its bounds are read.
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      const renderer = getActiveRenderer();
      renderer?.fitToBounds(renderer.boundsOfRefs([ref]));
    }),
  );
}

export function ComparePanel() {
  const t = useTranslations("viewer.comparePanel");
  const models = useViewerStore((s) => s.models);
  const ready = useMemo(() => models.filter((model) => model.load.status === "ready"), [models]);

  const baseModelId = useCompareStore((s) => s.baseModelId);
  const headModelId = useCompareStore((s) => s.headModelId);
  const scope = useCompareStore((s) => s.scope);
  const matchByContent = useCompareStore((s) => s.matchByContent);
  const ignoreOpenings = useCompareStore((s) => s.ignoreOpenings);
  const status = useCompareStore((s) => s.status);
  const error = useCompareStore((s) => s.error);
  const result = useCompareStore((s) => s.result);
  const store = useCompareStore.getState();

  // Until the user picks: the first two models by file name, A before B.
  // Not load order — files opened together finish parsing in any order —
  // while revision names usually sort in time (v1, v2; 2026-03, 2026-05).
  useEffect(() => {
    const ids = [...ready]
      .sort((a, b) => a.summary.name.localeCompare(b.summary.name, undefined, { numeric: true }))
      .map((model) => model.summary.id);
    const state = useCompareStore.getState();
    if (ids.length < 2) return;
    if (!state.baseModelId || !ids.includes(state.baseModelId)) {
      state.setBase(ids.find((id) => id !== state.headModelId) ?? null);
    }
    const base = useCompareStore.getState().baseModelId;
    if (!state.headModelId || !ids.includes(state.headModelId) || state.headModelId === base) {
      state.setHead(ids.find((id) => id !== base) ?? null);
    }
  }, [ready]);

  const running = status === "fingerprinting" || status === "comparing";
  const canRun = Boolean(baseModelId && headModelId && baseModelId !== headModelId) && !running;

  const errorMessage = error === "model-not-loaded" ? t("modelNotLoaded") : error;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-compare-panel>
      <PanelHeader tab="compare" busy={running}>
        {result && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="sm" className="h-7 w-7 p-0" aria-label={t("clear")} onClick={store.clear}>
                <X className="h-3.5 w-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t("clear")}</TooltipContent>
          </Tooltip>
        )}
      </PanelHeader>

      {/* A block, not a flex column: flex items shrink, and the virtual list
          — whose height is only its own scroll box — would shrink to nothing. */}
      <div className="min-h-0 flex-1 space-y-3 overflow-auto p-2">
        {ready.length < 2 ? (
          <p className="text-muted-foreground p-2 text-xs leading-relaxed" data-compare-empty>
            {t("needTwoModels")}
          </p>
        ) : (
          <section className="space-y-2" aria-label={t("setup")}>
            <div className="flex items-end gap-1">
              <div className="min-w-0 flex-1 space-y-2">
                <ModelPicker
                  label={t("base")}
                  value={baseModelId}
                  onChange={store.setBase}
                  models={ready}
                  testId="compare-base"
                />
                <ModelPicker
                  label={t("head")}
                  value={headModelId}
                  onChange={store.setHead}
                  models={ready}
                  testId="compare-head"
                />
              </div>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="sm" className="mb-0.5 h-8 w-8 p-0" aria-label={t("swap")} onClick={store.swap}>
                    <ArrowUpDown className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{t("swap")}</TooltipContent>
              </Tooltip>
            </div>

            <div className="space-y-1">
              <Label className="text-[11px]">{t("scope")}</Label>
              <Select value={scope} onValueChange={(value) => store.setScope(value as ComparisonScope)}>
                <SelectTrigger size="sm" className="h-8 w-full text-xs" aria-label={t("scope")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SCOPES.map((option) => (
                    <SelectItem key={option} value={option}>
                      {t(`scopes.${option}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <CheckboxRow
              id="compare-content"
              checked={matchByContent}
              onChange={store.setMatchByContent}
              label={t("matchByContent")}
              hint={t("matchByContentHint")}
            />
            <CheckboxRow
              id="compare-openings"
              checked={ignoreOpenings}
              onChange={store.setIgnoreOpenings}
              label={t("ignoreOpenings")}
              hint={t("ignoreOpeningsHint")}
            />

            <Button size="sm" className="h-8 w-full text-xs" disabled={!canRun} onClick={() => void store.run()}>
              {running ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <GitCompareArrows className="h-3.5 w-3.5" aria-hidden />}
              {running ? t(`status.${status}`) : result ? t("compareAgain") : t("compare")}
            </Button>
            {baseModelId && baseModelId === headModelId && (
              <p className="text-destructive text-[11px]">{t("sameModel")}</p>
            )}
            {status === "failed" && errorMessage && (
              <p className="text-destructive text-[11px]" role="alert">
                {t("failed", { error: errorMessage })}
              </p>
            )}
            <p className="text-muted-foreground text-[10px] leading-snug">{t("localOnly")}</p>
          </section>
        )}

        {result && <Results result={result} />}
      </div>
    </div>
  );
}

function ModelPicker({
  label,
  value,
  onChange,
  models,
  testId,
}: {
  label: string;
  value: string | null;
  onChange: (id: string) => void;
  models: Array<{ summary: { id: string; name: string }; colour: string }>;
  testId: string;
}) {
  return (
    <div className="space-y-1">
      <Label className="text-[11px]">{label}</Label>
      <Select value={value ?? undefined} onValueChange={onChange}>
        <SelectTrigger size="sm" className="h-8 w-full text-xs" aria-label={label} data-testid={testId}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {models.map((model) => (
            <SelectItem key={model.summary.id} value={model.summary.id}>
              <span className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: model.colour }} aria-hidden />
              <span className="truncate">{model.summary.name}</span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function CheckboxRow({
  id,
  checked,
  onChange,
  label,
  hint,
}: {
  id: string;
  checked: boolean;
  onChange: (on: boolean) => void;
  label: string;
  hint: string;
}) {
  return (
    <div className="flex items-start gap-2">
      <Checkbox id={id} checked={checked} onCheckedChange={(v) => onChange(v === true)} />
      <div className="space-y-0.5">
        <Label htmlFor={id} className="cursor-pointer text-[11px] font-medium">
          {label}
        </Label>
        <p className="text-muted-foreground text-[10px] leading-snug">{hint}</p>
      </div>
    </div>
  );
}

function Results({ result }: { result: CompareResult }) {
  const t = useTranslations("viewer.comparePanel");
  const shown = useCompareStore((s) => s.shown);
  const toggleShown = useCompareStore((s) => s.toggleShown);
  const focusedKey = useCompareStore((s) => s.focusedKey);
  const focus = useCompareStore((s) => s.focus);
  const [query, setQuery] = useState("");
  const { comparison } = result;

  // The list is of changes; unchanged elements are the ghosted backdrop.
  const changes = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const order: Record<ComparisonState, number> = { added: 0, modified: 1, deleted: 2, unchanged: 3 };
    return comparison.entries
      .filter((entry) => entry.state !== "unchanged" && shown[entry.state])
      .filter(
        (entry) =>
          !needle ||
          entry.name.toLowerCase().includes(needle) ||
          entry.ifcType.toLowerCase().includes(needle) ||
          entry.key.toLowerCase().includes(needle),
      )
      .sort((a, b) => order[a.state] - order[b.state] || a.ifcType.localeCompare(b.ifcType) || a.name.localeCompare(b.name));
  }, [comparison, shown, query]);

  const focused = focusedKey ? comparison.entries.find((entry) => entry.key === focusedKey) ?? null : null;
  const total = comparison.counts.added + comparison.counts.modified + comparison.counts.deleted;

  return (
    <section className="space-y-2" aria-label={t("results")} data-compare-results>
      <div className="grid grid-cols-2 gap-1.5" role="group" aria-label={t("showStates")}>
        {STATES.map((state) => (
          <button
            key={state}
            type="button"
            aria-pressed={shown[state]}
            onClick={() => toggleShown(state)}
            data-compare-count={state}
            className={cn(
              "flex items-center gap-2 rounded-md border px-2 py-1.5 text-left transition-opacity",
              !shown[state] && "opacity-45",
            )}
            title={shown[state] ? t("hideState") : t("showState")}
          >
            <Swatch state={state} />
            <span className="min-w-0 flex-1">
              <span className="block text-sm leading-tight font-semibold tabular-nums">{comparison.counts[state]}</span>
              <span className="text-muted-foreground block truncate text-[10px]">{t(`states.${state}`)}</span>
            </span>
          </button>
        ))}
      </div>

      {(comparison.excludedTypes.length > 0 || comparison.ambiguousGroups > 0) && (
        <ul className="text-muted-foreground space-y-0.5 text-[10px] leading-snug">
          {comparison.excludedTypes.length > 0 && <li>{t("excluded", { types: comparison.excludedTypes.join(", ") })}</li>}
          {comparison.ambiguousGroups > 0 && <li>{t("ambiguous", { count: comparison.ambiguousGroups })}</li>}
        </ul>
      )}

      {total === 0 ? (
        <p className="text-muted-foreground text-xs" data-compare-identical>
          {t("identical")}
        </p>
      ) : (
        <>
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("search")}
            aria-label={t("search")}
            className="h-8 text-xs"
          />
          <ChangeList entries={changes} result={result} focusedKey={focusedKey} onFocus={focus} />
        </>
      )}

      {focused && <EntryDetail key={focused.key} entry={focused} result={result} />}
    </section>
  );
}

function ChangeList({
  entries,
  result,
  focusedKey,
  onFocus,
}: {
  entries: ComparisonEntry[];
  result: CompareResult;
  focusedKey: string | null;
  onFocus: (key: string) => void;
}) {
  // As in BCF's TopicList: the React Compiler cannot memoize a component that
  // uses `useVirtualizer` safely; memoized, the list stops updating on scroll.
  "use no memo";

  const t = useTranslations("viewer.comparePanel");
  const scrollRef = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 44,
    overscan: 8,
  });

  if (entries.length === 0) {
    return <p className="text-muted-foreground text-xs">{t("noMatches")}</p>;
  }

  return (
    <div ref={scrollRef} className="max-h-72 overflow-auto rounded-md border" data-compare-list>
      <ul className="relative w-full" style={{ height: `${virtualizer.getTotalSize()}px` }}>
        {virtualizer.getVirtualItems().map((item) => {
          const entry = entries[item.index];
          return (
            <li
              key={entry.key}
              ref={virtualizer.measureElement}
              data-index={item.index}
              className="absolute top-0 left-0 w-full"
              style={{ transform: `translateY(${item.start}px)` }}
            >
              <button
                type="button"
                data-compare-row={entry.state}
                className={cn(
                  "hover:bg-accent/60 flex w-full items-start gap-2 border-b px-2 py-1.5 text-left",
                  focusedKey === entry.key && "bg-accent",
                )}
                onClick={() => {
                  onFocus(entry.key);
                  showInViewer(entry, result);
                }}
              >
                <Swatch state={entry.state} className="mt-1" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium">{entry.name || entry.ifcType}</span>
                  <span className="text-muted-foreground block truncate text-[10px]">
                    {t(`states.${entry.state}`)} · {entry.ifcType}
                    {entry.changeKinds.length > 0 && ` · ${entry.changeKinds.map((kind) => t(`kinds.${kind}`)).join(", ")}`}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function EntryDetail({ entry, result }: { entry: ComparisonEntry; result: CompareResult }) {
  const t = useTranslations("viewer.comparePanel");
  const both = entry.baseExpressId !== undefined && entry.headExpressId !== undefined;

  const details = useQuery({
    queryKey: ["compare-entry", result.baseModelId, result.headModelId, entry.baseExpressId, entry.headExpressId],
    enabled: both && entry.state === "modified",
    staleTime: Infinity,
    retry: false,
    queryFn: async (): Promise<ElementChange[]> => {
      const base = getModelHandle(result.baseModelId);
      const head = getModelHandle(result.headModelId);
      if (!base || !head) throw new Error("model-not-loaded");
      const [before, after] = await Promise.all([
        base.getElementInfo(entry.baseExpressId!),
        head.getElementInfo(entry.headExpressId!),
      ]);
      return diffElementInfo(before, after);
    },
  });

  useEffect(() => {
    if (details.error) toast.error(t("detailFailed"));
  }, [details.error, t]);

  return (
    <section className="space-y-1.5 rounded-lg border p-2" aria-label={t("detail")} data-compare-detail>
      <header className="space-y-0.5">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold">
          <Swatch state={entry.state} />
          <span className="truncate">{entry.name || entry.ifcType}</span>
        </h3>
        <p className="text-muted-foreground truncate font-mono text-[10px]">{entry.key}</p>
        <p className="text-muted-foreground text-[10px]">
          {t(`states.${entry.state}`)} · {entry.ifcType}
        </p>
        {entry.contentMatch && <p className="text-[10px]">{t(`contentMatch.${entry.contentMatch}`)}</p>}
      </header>

      {entry.state === "added" && <p className="text-muted-foreground text-[11px]">{t("onlyInHead")}</p>}
      {entry.state === "deleted" && <p className="text-muted-foreground text-[11px]">{t("onlyInBase")}</p>}

      {entry.state === "modified" && (
        <>
          <div className="flex flex-wrap gap-1">
            {entry.changeKinds.map((kind) => (
              <span key={kind} className="bg-muted rounded px-1.5 py-0.5 text-[10px]">
                {t(`kinds.${kind}`)}
              </span>
            ))}
          </div>
          {entry.changeKinds.includes("geometry") && (
            <p className="text-muted-foreground text-[11px]">{t("geometryChanged")}</p>
          )}
          {entry.changeKinds.includes("container") && (
            <p className="text-muted-foreground text-[11px]">{t("containerChanged")}</p>
          )}
          {details.isLoading && (
            <p className="text-muted-foreground flex items-center gap-1 text-[11px]">
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> {t("readingValues")}
            </p>
          )}
          {details.data && details.data.length > 0 && <ChangeTable changes={details.data} />}
          {details.data && details.data.length === 0 && entry.changeKinds.includes("data") && (
            <p className="text-muted-foreground text-[11px]">{t("noValueChanges")}</p>
          )}
        </>
      )}
    </section>
  );
}

function ChangeTable({ changes }: { changes: ElementChange[] }) {
  const t = useTranslations("viewer.comparePanel");
  const value = (text: string | undefined) =>
    text === undefined ? <span className="text-muted-foreground italic">{t("absent")}</span> : text === "" ? <span className="text-muted-foreground italic">{t("empty")}</span> : text;
  return (
    <table className="w-full table-fixed text-[11px]" data-compare-changes>
      <thead>
        <tr className="text-muted-foreground text-left text-[10px]">
          <th className="w-[38%] pb-1 font-medium">{t("columns.name")}</th>
          <th className="pb-1 font-medium">{t("columns.before")}</th>
          <th className="pb-1 font-medium">{t("columns.after")}</th>
        </tr>
      </thead>
      <tbody>
        {changes.map((change, index) => (
          <tr key={`${change.group}:${change.set}:${change.name}:${index}`} className="border-t align-top">
            <td className="py-1 pr-1 break-words">
              {change.set && <span className="text-muted-foreground block text-[10px]">{change.set}</span>}
              {change.name}
            </td>
            <td className="text-muted-foreground py-1 pr-1 break-words">{value(change.before)}</td>
            <td className="py-1 font-medium break-words">{value(change.after)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default ComparePanel;
