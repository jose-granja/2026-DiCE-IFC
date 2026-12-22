"use client";

import { useEffect, useMemo, useState, type ReactElement } from "react";
import { useTranslations } from "next-intl";
import { useQuery } from "@tanstack/react-query";
import {
  Box,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Filter,
  FilterX,
  Focus,
  Layers,
  Shapes,
  SquareDashed,
} from "lucide-react";
import { toast } from "sonner";

import type { SpatialNodeView } from "@/lib/ifc/types";
import {
  elementSubtreeIds,
  subtreeRefs,
  topLevelElements,
  type ElementParts,
} from "@/lib/viewer/hierarchy";
import { getActiveRenderer } from "@/lib/viewer/active-renderer";
import { getModelHandle } from "@/lib/viewer/loader";
import {
  refKey,
  useViewerStore,
  type EntityRef,
  type ViewerModel,
} from "@/lib/viewer/store";
import { zoomToRefs } from "@/lib/viewer/zoom-to-refs";
import { Badge } from "@/components/ui/badge";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { cn } from "@/lib/utils";

/**
 * The federated spatial tree: one root per model, then that model's own
 * hierarchy. Selecting a spatial node selects every object in that subtree;
 * its action buttons apply the same scope to visibility and isolation.
 *
 * A double-click on a node or an element zooms to it (`zoomToRefs`, as a
 * double-click in the viewport does), and a right-click on any row — node,
 * group or element — opens `TreeRowMenu`: zoom to, hide, isolate, make
 * transparent, on that row's scope. The menu acts on the row, not the
 * selection, so right-clicking a storey never changes what is selected.
 */
export function SpatialTree() {
  const t = useTranslations("viewer.spatialTree");
  const models = useViewerStore((state) => state.models);

  if (models.length === 0) {
    return (
      <p className="text-muted-foreground p-3 text-xs">{t("loadModel")}</p>
    );
  }

  return (
    <div role="tree" aria-label={t("treeLabel")} className="py-1 text-sm">
      {models.map((model) => (
        <ModelBranch key={model.summary.id} model={model} />
      ))}
    </div>
  );
}

function ModelBranch({ model }: { model: ViewerModel }) {
  const t = useTranslations("viewer.spatialTree");
  const [open, setOpen] = useState(true);

  return (
    <div
      role="treeitem"
      aria-expanded={open}
      aria-selected={false}
      aria-label={model.summary.name}
    >
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="hover:bg-accent flex w-full items-center gap-1.5 px-2 py-1 text-left"
      >
        <Chevron open={open} />
        <span
          aria-hidden
          className="h-2.5 w-2.5 shrink-0 rounded-sm"
          style={{ backgroundColor: model.colour }}
        />
        <span className="truncate font-medium">{model.summary.name}</span>
      </button>

      {open && (
        <div role="group">
          {model.spatialTree ? (
            <TreeNode
              node={model.spatialTree}
              modelId={model.summary.id}
              depth={1}
            />
          ) : (
            <p className="text-muted-foreground py-1 pl-8 text-xs">
              {t("readingStructure")}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function TreeNode({
  node,
  modelId,
  depth,
}: {
  node: SpatialNodeView;
  modelId: string;
  depth: number;
}) {
  // Open down to storeys (project → site → building → storey). Storeys stay
  // collapsed because a single one can contain tens of thousands of elements.
  const t = useTranslations("viewer.spatialTree");
  const [open, setOpen] = useState(depth < 4);
  const select = useViewerStore((state) => state.select);
  const selection = useViewerStore((state) => state.selection);
  const refs = useMemo(() => subtreeRefs(node, modelId), [modelId, node]);
  const selectedKeys = useMemo(
    () => new Set(selection.map(refKey)),
    [selection],
  );
  const selectedCount = refs.reduce(
    (count, ref) => count + Number(selectedKeys.has(refKey(ref))),
    0,
  );
  const hasSelection = selectedCount > 0;
  const fullySelected = refs.length > 0 && selectedCount === refs.length;

  const hasChildren = node.children.length > 0 || node.elementIds.length > 0;
  // Reveal a single element picked in the viewport. A subtree selection can
  // contain thousands of refs, so it must not force every descendant open.
  const expanded = open || (selection.length === 1 && hasSelection);
  const label = node.name || `#${node.expressId}`;

  // A storey's spatial children are almost always a flat run of `IfcSpace` —
  // one per room — which read as noise interleaved with the rare storey/zone
  // that also nests there. Grouped the same way `ElementList` groups
  // elements by class, just one level up: spaces are spatial nodes in their
  // own right (they can contain elements), not entries in `elementIds` — see
  // `getSpatialTree`'s own comment on why.
  const { spaces, otherChildren } = useMemo(() => {
    const spaces: SpatialNodeView[] = [];
    const otherChildren: SpatialNodeView[] = [];
    for (const child of node.children) {
      (child.type === "IfcSpace" ? spaces : otherChildren).push(child);
    }
    return { spaces, otherChildren };
  }, [node.children]);

  return (
    <div
      role="treeitem"
      aria-expanded={hasChildren ? expanded : undefined}
      aria-selected={hasSelection}
    >
      <TreeRowMenu refs={refs} label={label}>
        <div
          className={cn(
            "hover:bg-accent data-[state=open]:bg-accent flex items-center gap-1",
            fullySelected && "bg-accent text-accent-foreground",
            hasSelection && !fullySelected && "bg-accent/50",
          )}
          style={{ paddingLeft: `${depth * 12 + 8}px` }}
        >
          {hasChildren ? (
            <button
              type="button"
              aria-label={expanded ? t("collapse") : t("expand")}
              onClick={() => setOpen((value) => !value)}
              className="shrink-0 p-0.5"
            >
              <Chevron open={expanded} />
            </button>
          ) : (
            <span className="w-4 shrink-0" />
          )}

          <button
            type="button"
            onClick={(event) => {
              if (event.shiftKey) {
                // Shift adds a subtree. If it is already fully selected, the
                // same gesture removes it as a group.
                select(refs, fullySelected ? "toggle" : "add");
              } else {
                select(refs, "replace");
              }
            }}
            onDoubleClick={() => zoomToScope(refs, label, t)}
            className="flex min-w-0 flex-1 items-center gap-1.5 py-1 text-left"
            title={label}
          >
            <span className="min-w-0 flex-1 truncate">
              {label}
              {node.elevation !== undefined && (
                <span className="text-muted-foreground ml-1.5 text-xs tabular-nums">
                  {node.elevation.toFixed(2)} m
                </span>
              )}
            </span>
            {/* Every spatial-structure class the engine reports — project, site,
                building, storey, space, spatial zone — not a hardcoded list, so
                a class this tree has never special-cased still gets a badge. */}
            {node.type && (
              <Badge
                variant="outline"
                className="h-4 shrink-0 px-1 text-[10px] font-normal"
              >
                {node.type}
              </Badge>
            )}
          </button>

          <VisibilityActions refs={refs} label={label} />
        </div>
      </TreeRowMenu>

      {expanded && (
        <div role="group">
          {otherChildren.map((child) => (
            <TreeNode
              key={child.expressId}
              node={child}
              modelId={modelId}
              depth={depth + 1}
            />
          ))}
          {spaces.length > 0 && (
            <SpaceGroup spaces={spaces} modelId={modelId} depth={depth + 1} />
          )}
          {node.elementIds.length > 0 && (
            <ElementList
              elementIds={topLevelElements(node)}
              parts={node.elementParts ?? NO_PARTS}
              modelId={modelId}
              depth={depth + 1}
            />
          )}
        </div>
      )}
    </div>
  );
}

/**
 * A storey's `IfcSpace` children, collapsed into one group.
 *
 * Unlike an `ElementList` row, a space is a full `SpatialNodeView` — it can
 * contain its own elements (furniture, boundary members) — so each one stays
 * a real, independently expandable `TreeNode` rather than a flattened row.
 * Only the *listing* is grouped, not the node itself.
 */
function SpaceGroup({
  spaces,
  modelId,
  depth,
}: {
  spaces: SpatialNodeView[];
  modelId: string;
  depth: number;
}) {
  const [open, setOpen] = useState(true);
  // Each space with what it contains, as clicking the space itself would.
  const refs = useMemo(() => {
    const all = new Map<string, EntityRef>();
    for (const space of spaces) {
      for (const ref of subtreeRefs(space, modelId)) all.set(refKey(ref), ref);
    }
    return [...all.values()];
  }, [spaces, modelId]);

  return (
    <div role="treeitem" aria-expanded={open} aria-selected={false}>
      <GroupHeader
        label="IfcSpace"
        count={spaces.length}
        open={open}
        onToggle={() => setOpen((value) => !value)}
        refs={refs}
        depth={depth}
      />

      {open && (
        <div role="group">
          {spaces.map((space) => (
            <TreeNode
              key={space.expressId}
              node={space}
              modelId={modelId}
              depth={depth + 1}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * A group's header row — IfcSpace, or a class such as IfcWall — with the same
 * hide and isolate buttons as a spatial node, acting on every element in the
 * group. The toggle is a button of its own beside them: buttons do not nest.
 */
function GroupHeader({
  label,
  count,
  open,
  onToggle,
  refs,
  depth,
}: {
  label: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  refs: EntityRef[];
  depth: number;
}) {
  return (
    <TreeRowMenu refs={refs} label={label}>
      <div
        className="hover:bg-accent data-[state=open]:bg-accent flex items-center gap-1 text-xs"
        style={{ paddingLeft: `${depth * 12 + 8}px` }}
      >
        <button
          type="button"
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-center gap-1 py-1 text-left"
        >
          <Chevron open={open} />
          <Shapes className="text-muted-foreground h-3 w-3 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate font-medium">{label}</span>
          <span className="text-muted-foreground mr-1 shrink-0 tabular-nums">
            {count}
          </span>
        </button>
        <VisibilityActions refs={refs} label={label} compact />
      </div>
    </TreeRowMenu>
  );
}

/** A single class group can hold tens of thousands of elements; capped per group, not per storey — a storey of 5000 walls and 3 doors used to bury the doors under the flat cap. */
const ELEMENT_CAP = 200;

const NO_PARTS: ElementParts = {};

/** Grouping key for an element `entityTypeByRef` has no entry for yet — still loading, or a class-less mesh. */
const UNKNOWN_CLASS = "";

/**
 * A storey's elements, grouped by IFC class.
 *
 * The class comes from `entityTypeByRef` — already populated from the loaded
 * geometry, so grouping is instant and needs no fetch. Names are a separate,
 * lazy fetch: only the rows actually shown (capped per group) are resolved,
 * keyed on the exact id list so switching groups open/closed re-triggers it
 * only when the shown set really changes.
 */
function ElementList({
  elementIds,
  parts,
  modelId,
  depth,
}: {
  elementIds: number[];
  parts: ElementParts;
  modelId: string;
  depth: number;
}) {
  const entityTypeByRef = useViewerStore((state) => state.entityTypeByRef);

  const groups = useMemo(() => {
    const byType = new Map<string, number[]>();
    for (const expressId of elementIds) {
      const type =
        entityTypeByRef.get(refKey({ modelId, expressId })) ?? UNKNOWN_CLASS;
      const list = byType.get(type);
      if (list) list.push(expressId);
      else byType.set(type, [expressId]);
    }
    return [...byType.entries()]
      .map(([type, ids]) => ({ type, ids, shown: ids.slice(0, ELEMENT_CAP) }))
      .sort((a, b) => b.ids.length - a.ids.length || a.type.localeCompare(b.type));
  }, [elementIds, entityTypeByRef, modelId]);

  const shownIds = useMemo(
    () => groups.flatMap((group) => group.shown),
    [groups],
  );

  // One fetch for every visible row across every group in this storey, rather
  // than one per group — a storey with forty classes should not cost forty
  // worker round trips for a panel the user has to scroll to see most of.
  const { data: entities } = useQuery({
    queryKey: ["spatial-tree-names", modelId, shownIds],
    enabled: shownIds.length > 0,
    staleTime: Infinity,
    queryFn: async () => {
      const handle = getModelHandle(modelId);
      if (!handle) return [];
      return handle.getEntities({ expressIds: shownIds });
    },
  });
  const namesById = useMemo(() => {
    const map = new Map<number, string>();
    for (const entity of entities ?? []) map.set(entity.expressId, entity.name);
    return map;
  }, [entities]);

  // `entityTypeByRef` comes from geometry and has no entry for an element with
  // no representation (an `IfcWall` can legally have `Representation = $`) —
  // this properties fetch knows its class regardless, so feed it back into the
  // same cache `entityTypeByRef` already is. The group that element sits in
  // corrects itself on the next render instead of staying "Unspecified" forever.
  const registerEntityTypes = useViewerStore((state) => state.registerEntityTypes);
  useEffect(() => {
    if (entities && entities.length > 0) registerEntityTypes(modelId, entities);
  }, [entities, modelId, registerEntityTypes]);

  return (
    <>
      {groups.map((group) => (
        <ClassGroup
          key={group.type || UNKNOWN_CLASS}
          type={group.type}
          ids={group.ids}
          shown={group.shown}
          namesById={namesById}
          parts={parts}
          modelId={modelId}
          depth={depth}
        />
      ))}
    </>
  );
}

function ClassGroup({
  type,
  ids,
  shown,
  namesById,
  parts,
  modelId,
  depth,
}: {
  type: string;
  ids: number[];
  shown: number[];
  namesById: Map<number, string>;
  parts: ElementParts;
  modelId: string;
  depth: number;
}) {
  const t = useTranslations("viewer.spatialTree");
  const [open, setOpen] = useState(true);
  const label = type || t("unknownClass");
  const count = ids.length;
  // Every element of the class, not only the rows shown under the cap, and
  // each with its parts: hiding "IfcCurtainWall" must hide the panels.
  const refs = useMemo(() => {
    const all = new Set<number>();
    for (const expressId of ids) {
      for (const id of elementSubtreeIds(expressId, parts)) all.add(id);
    }
    return [...all].map((expressId) => ({ modelId, expressId }));
  }, [ids, modelId, parts]);

  return (
    <div role="treeitem" aria-expanded={open} aria-selected={false}>
      <GroupHeader
        label={label}
        count={count}
        open={open}
        onToggle={() => setOpen((value) => !value)}
        refs={refs}
        depth={depth}
      />

      {open && (
        <div role="group">
          {shown.map((expressId) => (
            <ElementRow
              key={expressId}
              expressId={expressId}
              modelId={modelId}
              type={type}
              name={namesById.get(expressId)}
              parts={parts}
              depth={depth + 1}
            />
          ))}
          {count > shown.length && (
            <p
              className="text-muted-foreground py-1 text-xs"
              style={{ paddingLeft: `${(depth + 1) * 12 + 28}px` }}
            >
              {t("moreElements", { count: count - shown.length })}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * One element. With parts (`IfcRelAggregates`) — a curtain wall's plates and
 * members, a stair's flights — it opens onto them, as on ifclite.com, and
 * selecting, hiding or isolating it acts on the whole: a curtain wall draws
 * nothing itself, so its own id alone would select nothing visible.
 */
function ElementRow({
  expressId,
  modelId,
  type,
  name,
  parts,
  depth,
}: {
  expressId: number;
  modelId: string;
  type: string;
  name: string | undefined;
  parts: ElementParts;
  depth: number;
}) {
  const t = useTranslations("viewer.spatialTree");
  const select = useViewerStore((state) => state.select);
  const selection = useViewerStore((state) => state.selection);
  const [open, setOpen] = useState(false);
  const ownParts = parts[expressId];
  const hasParts = (ownParts?.length ?? 0) > 0;
  const refs = useMemo(
    () =>
      elementSubtreeIds(expressId, parts).map((id) => ({ modelId, expressId: id })),
    [expressId, modelId, parts],
  );
  const selectedKeys = useMemo(() => new Set(selection.map(refKey)), [selection]);
  const isSelected = selectedKeys.has(refKey({ modelId, expressId }));
  const selectedCount = hasParts
    ? refs.reduce((count, ref) => count + Number(selectedKeys.has(refKey(ref))), 0)
    : Number(isSelected);
  const fullySelected = selectedCount === refs.length;
  // Reveal a single part picked in the viewport, as `TreeNode` reveals an
  // element: a plate clicked in the 3D view opens its curtain wall here.
  const expanded =
    hasParts && (open || (selection.length === 1 && selectedCount > 0 && !isSelected));
  // A name still loading reads as the express id, the same fallback the tree
  // always used — never a blank row while the fetch is in flight.
  const label = name || `#${expressId}`;

  return (
    <div
      role="treeitem"
      aria-label={label}
      aria-expanded={hasParts ? expanded : undefined}
      aria-selected={selectedCount > 0}
    >
      <TreeRowMenu refs={refs} label={label}>
        <div
          ref={(element) => {
            // Group selection highlights many rows. Scrolling is useful only for
            // a single element picked from the viewport.
            if (isSelected && selection.length === 1 && element) {
              element.scrollIntoView({ block: "nearest" });
            }
          }}
          className={cn(
            "hover:bg-accent data-[state=open]:bg-accent flex items-center gap-1 py-0.5 text-xs",
            fullySelected && "bg-accent text-accent-foreground",
            selectedCount > 0 && !fullySelected && "bg-accent/50",
          )}
          style={{ paddingLeft: `${depth * 12 + 12}px` }}
        >
          {hasParts ? (
            <button
              type="button"
              aria-label={expanded ? t("collapse") : t("expand")}
              onClick={() => setOpen((value) => !value)}
              className="shrink-0"
            >
              <Chevron open={expanded} />
            </button>
          ) : (
            <span className="w-3.5 shrink-0" />
          )}
          <button
            type="button"
            onClick={(event) => {
              if (!event.shiftKey) select(refs, "replace");
              else if (!hasParts) select(refs, "toggle");
              else select(refs, fullySelected ? "toggle" : "add");
            }}
            onDoubleClick={() => zoomToScope(refs, label, t)}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            title={label}
          >
            <Layers className="text-muted-foreground h-3 w-3 shrink-0" />
            <span className="truncate">{label}</span>
            {hasParts && (
              <span className="text-muted-foreground shrink-0 tabular-nums">
                {ownParts!.length}
              </span>
            )}
            {type && (
              <Badge
                variant="outline"
                className="h-4 shrink-0 px-1 text-[10px] font-normal"
              >
                {type}
              </Badge>
            )}
          </button>
          <VisibilityActions refs={refs} label={label} compact />
        </div>
      </TreeRowMenu>

      {expanded && (
        <div role="group">
          <PartList
            partIds={ownParts!}
            parts={parts}
            modelId={modelId}
            depth={depth + 1}
          />
        </div>
      )}
    </div>
  );
}

/**
 * An element's parts, in the file's order, as ElementRows of their own (a
 * part can have parts). Names are fetched only once the whole is opened, and
 * capped like a class group.
 */
function PartList({
  partIds,
  parts,
  modelId,
  depth,
}: {
  partIds: readonly number[];
  parts: ElementParts;
  modelId: string;
  depth: number;
}) {
  const t = useTranslations("viewer.spatialTree");
  const entityTypeByRef = useViewerStore((state) => state.entityTypeByRef);
  const registerEntityTypes = useViewerStore((state) => state.registerEntityTypes);
  const shown = useMemo(() => partIds.slice(0, ELEMENT_CAP), [partIds]);

  const { data: entities } = useQuery({
    queryKey: ["spatial-tree-names", modelId, shown],
    enabled: shown.length > 0,
    staleTime: Infinity,
    queryFn: async () => {
      const handle = getModelHandle(modelId);
      if (!handle) return [];
      return handle.getEntities({ expressIds: [...shown] });
    },
  });
  const byId = useMemo(() => {
    const map = new Map<number, { name: string; type: string }>();
    for (const entity of entities ?? []) {
      map.set(entity.expressId, { name: entity.name, type: entity.type });
    }
    return map;
  }, [entities]);
  // A part with no representation has no class from the geometry; the
  // properties fetch knows it (see `ElementList`).
  useEffect(() => {
    if (entities && entities.length > 0) registerEntityTypes(modelId, entities);
  }, [entities, modelId, registerEntityTypes]);

  return (
    <>
      {shown.map((expressId) => (
        <ElementRow
          key={expressId}
          expressId={expressId}
          modelId={modelId}
          type={
            entityTypeByRef.get(refKey({ modelId, expressId })) ??
            byId.get(expressId)?.type ??
            UNKNOWN_CLASS
          }
          name={byId.get(expressId)?.name}
          parts={parts}
          depth={depth}
        />
      ))}
      {partIds.length > shown.length && (
        <p
          className="text-muted-foreground py-1 text-xs"
          style={{ paddingLeft: `${depth * 12 + 28}px` }}
        >
          {t("moreElements", { count: partIds.length - shown.length })}
        </p>
      )}
    </>
  );
}

function VisibilityActions({
  refs,
  label,
  compact = false,
}: {
  refs: EntityRef[];
  label: string;
  compact?: boolean;
}) {
  const t = useTranslations("viewer.spatialTree");
  const hidden = useViewerStore((state) => state.hidden);
  const isolated = useViewerStore((state) => state.isolated);
  const hide = useViewerStore((state) => state.hide);
  const show = useViewerStore((state) => state.show);
  const isolate = useViewerStore((state) => state.isolate);
  const clearIsolation = useViewerStore((state) => state.clearIsolation);
  const { hasHidden, isIsolated } = scopeState(refs, hidden, isolated);
  const buttonClass = cn(
    "hover:bg-background/80 shrink-0 rounded p-1",
    compact ? "h-5 w-5" : "h-6 w-6",
  );

  return (
    <span className="mr-1 flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        className={cn(buttonClass, hasHidden && "text-muted-foreground")}
        aria-label={t(hasHidden ? "show" : "hide", { name: label })}
        title={t(hasHidden ? "show" : "hide", { name: label })}
        onClick={() => (hasHidden ? show(refs) : hide(refs))}
      >
        {hasHidden ? (
          <EyeOff className="h-3.5 w-3.5" aria-hidden />
        ) : (
          <Eye className="h-3.5 w-3.5" aria-hidden />
        )}
      </button>
      <button
        type="button"
        className={cn(
          buttonClass,
          isIsolated && "bg-primary/15 text-primary",
        )}
        aria-label={t(isIsolated ? "clearIsolation" : "isolate", {
          name: label,
        })}
        title={t(isIsolated ? "clearIsolation" : "isolate", { name: label })}
        aria-pressed={isIsolated}
        onClick={() =>
          isIsolated ? clearIsolation() : isolate(refs, "intersect")
        }
      >
        <Filter className="h-3.5 w-3.5" aria-hidden />
      </button>
    </span>
  );
}

/** Whether any of a row's elements is hidden, and whether the row is exactly what is isolated. */
function scopeState(
  refs: EntityRef[],
  hidden: ReadonlySet<string>,
  isolated: ReadonlySet<string> | null,
) {
  const keys = refs.map(refKey);
  return {
    keys,
    hasHidden: keys.some((key) => hidden.has(key)),
    isIsolated:
      isolated !== null &&
      isolated.size === keys.length &&
      keys.every((key) => isolated.has(key)),
  };
}

type TreeT = ReturnType<typeof useTranslations<"viewer.spatialTree">>;

/**
 * Frame a row's elements from the current side. Says so when there is
 * nothing to frame — a node of representation-less elements, or one whose
 * geometry is still loading — rather than leaving a double-click to do
 * nothing at all.
 */
function zoomToScope(refs: EntityRef[], label: string, t: TreeT) {
  const renderer = getActiveRenderer();
  if (!renderer) return;
  if (!zoomToRefs(renderer, refs, useViewerStore.getState().isVisible)) {
    toast.info(t("menu.nothingToZoom", { name: label }));
  }
}

/**
 * The right-click menu of a tree row. The row is the trigger, so the browser's
 * context-menu key and Shift+F10 open it too, on the focused row.
 */
function TreeRowMenu({
  refs,
  label,
  children,
}: {
  refs: EntityRef[];
  label: string;
  children: ReactElement;
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent data-tree-context-menu className="min-w-48">
        <TreeRowMenuItems refs={refs} label={label} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** Mounted only while the menu is open, so a closed row subscribes to nothing. */
function TreeRowMenuItems({ refs, label }: { refs: EntityRef[]; label: string }) {
  const t = useTranslations("viewer.spatialTree");
  const hidden = useViewerStore((state) => state.hidden);
  const isolated = useViewerStore((state) => state.isolated);
  const translucent = useViewerStore((state) => state.translucent);
  const { keys, hasHidden, isIsolated } = scopeState(refs, hidden, isolated);
  // Solid again only when all of it is see-through, as in the viewport's menu.
  const allTranslucent = keys.length > 0 && keys.every((key) => translucent.has(key));
  const empty = refs.length === 0;

  const toggleHidden = () => {
    const store = useViewerStore.getState();
    if (hasHidden) store.show(refs);
    else store.hide(refs);
  };
  const toggleIsolation = () => {
    const store = useViewerStore.getState();
    // `intersect`, as the row's own isolate button: the subtree is a scope the
    // class filter can still narrow.
    if (isIsolated) store.clearIsolation();
    else store.isolate(refs, "intersect");
  };

  return (
    <>
      <ContextMenuLabel className="max-w-64 truncate text-xs">{label}</ContextMenuLabel>
      <ContextMenuItem disabled={empty} onSelect={() => zoomToScope(refs, label, t)}>
        <Focus />
        {t("menu.zoomTo")}
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem disabled={empty} onSelect={toggleHidden}>
        {hasHidden ? <Eye /> : <EyeOff />}
        {hasHidden ? t("menu.show") : t("menu.hide")}
      </ContextMenuItem>
      <ContextMenuItem disabled={empty} onSelect={toggleIsolation}>
        {isIsolated ? <FilterX /> : <Filter />}
        {isIsolated ? t("menu.clearIsolation") : t("menu.isolate")}
      </ContextMenuItem>
      <ContextMenuItem
        disabled={empty}
        onSelect={() => useViewerStore.getState().setTranslucent(refs, !allTranslucent)}
      >
        {allTranslucent ? <Box /> : <SquareDashed />}
        {allTranslucent ? t("menu.makeSolid") : t("menu.makeTransparent")}
      </ContextMenuItem>
    </>
  );
}

function Chevron({ open }: { open: boolean }) {
  return open ? (
    <ChevronDown className="text-muted-foreground h-3.5 w-3.5 shrink-0" />
  ) : (
    <ChevronRight className="text-muted-foreground h-3.5 w-3.5 shrink-0" />
  );
}

export default SpatialTree;
