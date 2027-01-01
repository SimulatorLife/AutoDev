import {
    type Cell,
    type CellData,
    type Column,
    type ColumnDef,
    type ColumnMeta,
    constructTable,
    type CoreFeatures,
    flexRender,
    type RowData,
    type Table,
    type TableFeatures,
    tableFeatures
} from "@tanstack/react-table";
import React from "react";

import { EmptyState } from "../status/EmptyState.ts";
import { presentValue } from "../status/StatusBadge.ts";
import { ColumnHelp } from "./ColumnHelp.ts";

/**
How a cell lays out its content inside the column.

- `truncate` (explicit opt-in): one line, ellipsis when it does not fit. A truncating
  cell always keeps the whole value on its `title`, so the ellipsis never
  becomes the only copy -- see `truncatingCellTitle` for why that has to be
  derived from the node rather than assumed of the caller's markup.
- `tokens`: discrete items (chips, links, badges) that wrap onto new lines
  between items, and which claim a larger default width share so a list of
  chips does not degrade to one chip per line. A token with no break
  opportunity of its own -- a model id, a repository path -- breaks onto a
  second line rather than being cut short, because these columns exist to
  keep identifiers readable.
- `prose` (default): flowing text that wraps rather than hiding values.
- `path`: a filesystem or repository path, which wraps between its segments
  and never inside one. It is a fourth align rather than a special case of
  `tokens` because the two disagree about what a break is: `tokens` splits a
  token too wide for its cell mid-token on purpose, which is legible for a
  model id and wrong for a path, whose segments are already meaningful units.
  Render path cells with `PathText`, which supplies the break opportunities.
*/
export type ColumnAlign = "truncate" | "tokens" | "prose" | "path";

declare module "@tanstack/react-table" {
    /**
  Console presentation metadata for a TanStack column. TanStack owns the
  column and row model (id, header, cell); the Console owns how a column is
  laid out, so those concerns ride on the public `meta` slot rather than on a
  parallel column type.
  */
    /* eslint-disable unused-imports/no-unused-vars -- TanStack fixes the type-parameter list of ColumnMeta */
    interface ColumnMeta<in out TFeatures extends TableFeatures, in out TData extends RowData, TValue extends CellData> {
        /* eslint-enable unused-imports/no-unused-vars */
        /**
    Optional explanation of what this column is for, shown from a focusable
    help button beside the header label. The button references one
    description, which moves into a portaled tooltip when opened.
    
    Opt-in rather than universal because a help affordance on every column
    would be decoration; it belongs where a label alone is ambiguous, which is
    a property of the column rather than of the table.
    */
        readonly headerHelp?: string | undefined;
        /**
    Render this column's cells as semantic row headers.
    */
        readonly rowHeader?: boolean | undefined;
        /**
    Relative share of the table's width. Weights are resolved to
    percentages of the table's own width. Their sum is also the table's
    minimum width: below the content budget the table region scrolls rather
    than compressing every column and clipping its contents.
    
    Absolute lengths cannot work here: with `table-layout: fixed` the browser
    treats a declared `width` as a hard minimum and grows the table past its
    container rather than scaling it down.
    */
        readonly weight?: number | undefined;
        readonly align?: ColumnAlign | undefined;
        /**
    Clamp `prose` cells to this many lines. Requires `align: "prose"`.
    */
        readonly clampLines?: number | undefined;
        /**
    The cell's hover text, when what the cell shows is a summary of something
    the hover should spell out -- a count whose parts are the useful answer.
    `undefined` falls back to the cell's own text, as for every other cell.
    */
        readonly cellTitle?: ((row: TData) => string | undefined) | undefined;
    }
}

/**
Hook-free reactivity bindings for a single-render server table.

`DataTable` builds a fresh table per render and never mutates or subscribes
to state across renders, so atoms hold plain values with no-op subscriptions.
*/
const singleRenderReactivity: NonNullable<CoreFeatures["coreReactivityFeature"]> = {
    createOptionsStore: false,
    wrapExternalAtoms: false,
    addSubscription: () => undefined,
    unmount: () => undefined,
    schedule: (function_) => {
        function_();
    },
    batch: (function_) => {
        function_();
    },
    untrack: (function_) => function_(),
    createWritableAtom: <V>(initialValue: V) => {
        let value = initialValue;
        return {
            get: () => value,
            set: (updater: V | ((previous: V) => V)) => {
                value = typeof updater === "function" ? (updater as (previous: V) => V)(value) : updater;
            },
            subscribe: () => ({ unsubscribe: () => undefined })
        };
    },
    createReadonlyAtom: <V>(function_: () => V) => ({
        get: function_,
        subscribe: () => ({ unsubscribe: () => undefined })
    })
};

/**
The feature set every Console `DataTable` registers.

Only core table/row/column/header/cell behavior is enabled; sorting,
filtering and pagination belong to the server and the URL.
*/
export const dataTableFeatures = tableFeatures({
    coreReactivityFeature: singleRenderReactivity
});

export type DataTableFeatures = typeof dataTableFeatures;

export interface DataTableProperties<T extends RowData> {
    readonly data: readonly T[];
    readonly columns: readonly ColumnDef<DataTableFeatures, T, unknown>[];
    readonly keyExtractor: (row: T) => string;
    /**
  Required, and required for the same reason `EmptyState` never supplies a
  message of its own: an empty table has to say *which* resource was looked
  for and is absent, and only the caller knows. This prop used to default to
  `"No items to display."`, which every one of the seventeen list views
  overrode except the two that did not -- so `/agents` and `/permissions`
  inherited a sentence that named no resource, and a new list view would have
  inherited it silently. Making it required puts the choice back where the
  knowledge is, and the typecheck refuses a list view that skips it.
  */
    readonly emptyMessage: string;
    /**
  The name of the region the table scrolls in.
  
  Optional, because the table's own column headers already name it, and a
  view that knows a better name than its columns gives it. What the name is
  not optional about is that the region has one: a scrollable region is a
  landmark, and a landmark an operator cannot name is a landmark they cannot
  jump to.
  */
    readonly label?: string | undefined;
}

/**
The presentation metadata of a column, as the layout helpers read it.
*/
type LayoutMeta =
    Pick<ColumnMeta<DataTableFeatures, Record<string, unknown>, unknown>, "headerHelp" | "rowHeader" | "weight" | "align" | "clampLines"> | undefined;

/**
Width share granted to a `tokens` column when the view does not declare one.
Below roughly this share a list of chips degrades into one chip per line,
which turns a dense operator table into a wall of vertical stacks.

These defaults are expressed on the same scale the views author weights on
(a declared weight is roughly the column's share in pixels). A default that
was much smaller would leave every undeclared column as a sliver next to a
column that declared a few hundred units.
*/
const TOKENS_COLUMN_WEIGHT = 170;

/**
Weight granted to a column that declares nothing: enough for a short label
plus its cell padding.
*/
const DEFAULT_COLUMN_WEIGHT = 100;

function cellClassName(meta: LayoutMeta): string {
    const align = meta?.align ?? "prose";
    // `tokens` and `prose` both wrap; they differ in what they are for, not in
    // how they wrap.
    //
    // `tokens` was `break-normal` -- "wrap between items, never split a token" --
    // which is right until a token has nowhere to break. These columns hold
    // identifiers and repository paths, which have no spaces at all, so
    // `break-normal` did not truncate them either: it let them paint straight
    // out of the cell and across whatever column sat next to it. Measured at
    // 390px, the GitHub workflow path overran its own column by 511px and ran
    // underneath the trigger chips.
    //
    // `break-words` is the semantic that was actually wanted: a list of chips
    // still wraps between chips, and only a token too wide for the cell on its
    // own -- a path, a hash, a long identifier -- breaks mid-token onto a second
    // line, which is legible and stays inside the column. A header does not get
    // this: a header is a label, and splitting a label reads as a fault.
    if (align === "tokens" || align === "prose") {
        return "whitespace-normal break-words";
    }
    // No `break-words`: a path's only legal breaks are the ones `PathText` marks
    // with `<wbr>`, and letting the browser invent a break anywhere would undo the
    // only thing this align is for.
    if (align === "path") return "whitespace-normal break-normal";
    return "truncate";
}

/**
Clamp classes written out in full rather than interpolated into a class
name: Tailwind only emits rules for class strings it can see in the source,
so a dynamically built `line-clamp-${n}` would ship without any CSS.
*/
const LINE_CLAMP_CLASSES: Readonly<Record<number, string>> = {
    1: "line-clamp-1",
    2: "line-clamp-2",
    3: "line-clamp-3",
    4: "line-clamp-4",
    5: "line-clamp-5",
    6: "line-clamp-6"
};

/**
Line clamp for a `prose` cell.

`-webkit-line-clamp` only takes effect on a box display, so the clamp is
applied to a wrapper *inside* the cell rather than to the `<td>` itself: a
clamped table cell stops laying out as a table cell and the row height stops
tracking the content. Returns `null` when the column is not clamped, or when
it asks for a line count this component has no class for.

The wrapper leaves the ring its room. A clamp is an `overflow: hidden` box,
and a box that hides its overflow clips the focus ring of the control inside
it -- the ring is painted four pixels outside the control, and the clamp
cuts it off. The padding is the room; the negative margin is what keeps the
cell's own layout where it was, because the padding would otherwise push
the clamped text in and the row taller.
*/
function proseClampClass(meta: LayoutMeta): string | null {
    if ((meta?.align ?? "prose") !== "prose" || meta?.clampLines === undefined) return null;
    return LINE_CLAMP_CLASSES[Math.trunc(meta.clampLines)] ?? null;
}

const HEADER_WORD_BREAK = /[\s/-]+/u;

/**
The narrowest column that holds the longest word of its header whole.

A header letter is at most about 10px at `text-xs uppercase tracking-wider`,
beside the cell's own 32px of inset.
*/
function headerWordWidth(header: string): number {
    return Math.max(...header.split(HEADER_WORD_BREAK).map((word) => word.length)) * 10 + 32;
}

/**
`orchestrator` is the longest single word a role is called by: 80px beside
the cell's own 32px of inset. A hyphenated role wraps at its hyphen.
*/
export const ROLE_COLUMN_META = { weight: 120, align: "tokens" } as const;

/**
Effective width share for a column: what its view declares, but never so
little that its own header breaks inside a word.
*/
function columnWeight(meta: LayoutMeta, header: string): number {
    const declared =
        meta?.weight !== undefined && meta.weight > 0
            ? meta.weight
            : (meta?.align ?? "prose") === "tokens"
              ? TOKENS_COLUMN_WEIGHT
              : DEFAULT_COLUMN_WEIGHT;
    return Math.max(declared, headerWordWidth(header));
}

/**
The hover text for a truncating cell.

`truncate` is `white-space: nowrap` plus `overflow: hidden`, so a cell that
cannot fit its value shows the first few characters and nothing else. Every
such cell therefore has to keep the whole value somewhere, and for a long time
this only happened when the cell's content was a plain string. Everything else
was assumed to carry its own recovery -- on the reasoning that a chip titles
itself and a link holds the value in its destination.

Measured against the live router, that assumption was false for the majority of
the cells it covered, because most cells are not a chip and not a link. A
column of plain `<span>`s (the GitHub cron schedule, cut to "No schedule
trig…"), a column of `<div>` chip rows (GitHub trigger events, cut after the
first chip), and a column of styled `<a>`s (/tools EDIT, cut to "Provider rol…")
all had no title anywhere and no href that carried what was hidden. The
ellipsis was the only copy.

So the text is read out of the node tree instead of requiring the caller to
hand over a string. Flattening is what makes the rule true for every cell
rather than for the cells that happened to be simple.
*/
/**
Check whether normalized hover text needs whitespace collapsing or trimming so
already-clean single-line strings skip regex replacement in the cell loop.
*/
const COLLAPSIBLE_WHITESPACE_PATTERN = /^\s|\s$|\s{2}|[\r\n\t]/;

/**
The hover text for a truncating cell.

`truncate` is `white-space: nowrap` plus `overflow: hidden`, so a cell that
cannot fit its value shows the first few characters and nothing else. Every
such cell therefore has to keep the whole value somewhere, and for a long time
this only happened when the cell's content was a plain string. Everything else
was assumed to carry its own recovery -- on the reasoning that a chip titles
itself and a link holds the value in its destination.

Measured against the live router, that assumption was false for the majority of
the cells it covered, because most cells are not a chip and not a link. A
column of plain `<span>`s (the GitHub cron schedule, cut to "No schedule
trig…"), a column of `<div>` chip rows (GitHub trigger events, cut after the
first chip), and a column of styled `<a>`s (/tools EDIT, cut to "Provider rol…")
all had no title anywhere and no href that carried what was hidden. The
ellipsis was the only copy.

So the text is read out of the node tree instead of requiring the caller to
hand over a string. Flattening is what makes the rule true for every cell
rather than for the cells that happened to be simple.
*/
function truncatingCellTitleFromNode(content: React.ReactNode): string | undefined {
    // Empty cells collapse to "no title" because `title=""` is a tooltip with nothing in it.
    const raw = nodeText(content);
    const normalized = raw !== "" && COLLAPSIBLE_WHITESPACE_PATTERN.test(raw) ? raw.replaceAll(/\s+/g, " ").trim() : raw;
    return normalized === "" ? undefined : normalized;
}

/**
The text a node will render, without rendering it.

Elements contribute their children and nothing else, so a cell's title says
what the cell shows rather than describing it. Whitespace runs collapse so a
chip row does not become a tooltip full of line breaks.

The one exception is an element whose visible text arrives as a `label` prop
rather than as children. `StatusBadge` is written that way -- `label` is both
the word it renders and the accessible name -- so reading children alone found
nothing in a badge cell and the cell got no title at all, which is the same
hole this function exists to close, one level deeper. `label` is read
specifically rather than scanning every prop: it is the Console's one
convention for "this is the text I show", it is the only prop `StatusBadge`
and `Chip` use for it, and a general prop scan would eventually pick up a
`title` or a `href` and describe a cell with something other than its value.
*/
function nodeText(node: React.ReactNode): string {
    if (typeof node === "string") return node;
    if (typeof node === "number") return String(node);
    if (Array.isArray(node)) {
        let joined = "";
        for (const item of node) {
            const text = nodeText(item);
            if (text !== "") {
                joined = joined === "" ? text : `${joined} ${text}`;
            }
        }
        return joined;
    }
    if (React.isValidElement(node)) {
        const properties = node.props as {
            children?: React.ReactNode;
            label?: unknown;
        };
        const children = nodeText(properties.children);
        if (children !== "") return children;
        return typeof properties.label === "string" ? properties.label : "";
    }
    return "";
}

interface ColumnRenderSpec<T extends RowData> {
    readonly id: string;
    readonly widthStyle: { readonly width: string };
    readonly headerText: string;
    readonly headerHelp: string | undefined;
    readonly isRowHeader: boolean;
    readonly cellTag: "th" | "td";
    readonly cellClassName: string;
    readonly clampClassName: string | null;
    readonly isTruncated: boolean;
    readonly cellTitle: ((row: T) => string | undefined) | undefined;
    readonly cellTemplate: Column<DataTableFeatures, T, unknown>["columnDef"]["cell"];
    readonly isFunctionCell: boolean;
}

/**
Resolve every column's percentage width, header metadata, and body cell layout
once per render so the cell loop performs O(1) array lookups without repeating
class, width, or metadata computation per cell. Minimum width is the sum of
those weights, so the wrapper scrolls instead of shrinking columns below budget.
*/
function resolveColumnRenderSpecs<T extends RowData>(
    columns: readonly Column<DataTableFeatures, T, unknown>[]
): {
    readonly specs: readonly ColumnRenderSpec<T>[];
    readonly minWidthPx: number;
    readonly firstColumnPx: number;
} {
    const count = columns.length;
    const weights: number[] = [];
    let totalWeight = 0;

    for (const column of columns) {
        const weight = columnWeight(column.columnDef.meta, headerLabel(column));
        weights.push(weight);
        totalWeight += weight;
    }

    // Rounded so the emitted markup stays readable and stable; the last column
    // absorbs the rounding remainder so the shares still total 100%.
    const specs: ColumnRenderSpec<T>[] = [];
    let precedingPercentageSum = 0;

    for (const [index, column] of columns.entries()) {
        const meta = column.columnDef.meta;
        const headerText = headerLabel(column);
        const weight = weights[index]!;
        const rawScaledPercentage = index === count - 1 ? (100 - precedingPercentageSum) * 100 : (weight / totalWeight) * 10_000;
        const percentage = Math.round(rawScaledPercentage) / 100;
        precedingPercentageSum += percentage;

        const isRowHeader = meta?.rowHeader === true;
        const clamp = proseClampClass(meta);
        const template = column.columnDef.cell;

        specs.push({
            id: column.id,
            widthStyle: { width: `${percentage}%` },
            headerText,
            headerHelp: meta?.headerHelp,
            isRowHeader,
            cellTag: isRowHeader ? "th" : "td",
            cellClassName: `px-4 py-3 align-top ${cellClassName(meta)}${isRowHeader ? " font-medium" : ""}`,
            clampClassName: clamp === null ? null : `${clamp} p-1.5 -m-1.5`,
            isTruncated: (meta?.align ?? "prose") === "truncate",
            cellTitle: meta?.cellTitle,
            cellTemplate: template,
            isFunctionCell: typeof template === "function"
        });
    }

    return { specs, minWidthPx: totalWeight, firstColumnPx: weights[0] ?? 0 };
}

function buildBodyCellProperties<T extends RowData>(key: string, spec: ColumnRenderSpec<T>, title: string | undefined) {
    if (spec.isRowHeader) {
        return title === undefined
            ? { key, scope: "row" as const, className: spec.cellClassName, style: spec.widthStyle }
            : { key, scope: "row" as const, className: spec.cellClassName, style: spec.widthStyle, title };
    }
    return title === undefined
        ? { key, className: spec.cellClassName, style: spec.widthStyle }
        : { key, className: spec.cellClassName, style: spec.widthStyle, title };
}

/**
Build the TanStack table that owns this table's column and row model.

`constructTable` rather than `useTable`: the table is derived data for a
single render, there is no state to hold between renders, and `DataTable`
must stay hook-free so it renders on the server like every other Console
table. Sorting, filtering and pagination are not enabled here -- they belong
to the server and the URL -- so only the core feature set is registered.
*/
function buildTable<T extends RowData>(
    data: readonly T[],
    columns: readonly ColumnDef<DataTableFeatures, T, unknown>[],
    keyExtractor: (row: T) => string
): Table<DataTableFeatures, T> {
    return constructTable<DataTableFeatures, T>({
        features: dataTableFeatures,
        data,
        columns,
        getRowId: keyExtractor,
        renderFallbackValue: null
    });
}

/**
The node a cell renders, resolved from its TanStack column template.

`flexRender` mounts a function template as a component element, which keeps
the cell's node out of reach until React renders it. A truncating cell has
to derive its hover title from that node (see `truncatingCellTitle`), so a
function template is evaluated here, with the cell's own context, exactly as
the shared table always evaluated a cell. Cells are plain functions of their
row, never components with state, so nothing is lost by resolving them
eagerly. Every other template (a string) goes through `flexRender`.
*/
function cellContent<T extends RowData>(cell: Cell<DataTableFeatures, T, unknown>, spec: ColumnRenderSpec<T>): React.ReactNode {
    const context = cell.getContext();
    return presentValue(
        spec.isFunctionCell
            ? (spec.cellTemplate as (cellContext: typeof context) => React.ReactNode)(context)
            : flexRender(spec.cellTemplate, context)
    );
}

/**
A header is read as text, so its template has to be a string.
*/
function headerLabel<T extends RowData>(column: Column<DataTableFeatures, T, unknown>): string {
    const { header } = column.columnDef;
    if (typeof header !== "string") {
        throw new TypeError(
            `DataTable column "${column.id}" needs a string header: it names the column's region, help affordance and data attribute.`
        );
    }
    return header;
}

/**
The widest first column that may stay in view while the rest scroll.

A wider one would leave the scrolled columns less room than it takes itself on
the narrowest region that pins it (40rem, in `globals.css`).
*/
const MAX_PINNED_COLUMN_PX = 280;

export function DataTable<T extends RowData>({ data, columns, keyExtractor, emptyMessage, label }: DataTableProperties<T>): React.JSX.Element {
    if (data.length === 0) {
        return React.createElement(EmptyState, {
            message: emptyMessage,
            testId: "table"
        });
    }

    const table = buildTable(data, columns, keyExtractor);
    const leafColumns = table.getAllLeafColumns();
    const { specs, minWidthPx, firstColumnPx } = resolveColumnRenderSpecs(leafColumns);
    const specById = new Map<string, ColumnRenderSpec<T>>();
    for (const spec of specs) {
        specById.set(spec.id, spec);
    }

    const isIdentityPinned = firstColumnPx <= MAX_PINNED_COLUMN_PX;
    const tableRegionProperties = {
        className: "relative overflow-x-auto rounded-lg border border-border shadow",
        // `globals.css` owns the region's surface, its edge cue, and the first
        // column that stays in view while the others scroll.
        "data-table-region": isIdentityPinned ? "pinned" : "plain",
        // A control focused under the pinned column is scrolled clear of it.
        ...(isIdentityPinned && { style: { scrollPaddingInlineStart: `${firstColumnPx}px` } }),
        // The region scrolls sideways when the viewport cannot hold the table's
        // content budget, and a region that scrolls has to be reachable by
        // keyboard. The permission matrix was the case that needed it: its cells
        // hold no links and no controls, so nothing inside could be focused,
        // the region was not focusable either, and its right-hand columns were
        // reachable by a pointer and by nothing else. The region is focusable
        // and named, so the arrow keys scroll it and a screen reader says which
        // table it is.
        role: "region",
        "aria-label": label ?? specs.map((spec) => spec.headerText).join(", "),
        tabIndex: 0
    };
    const tableElement = React.createElement(
        "table",
        {
            // Fixed layout plus percentage widths keeps columns in their declared
            // ratio. The minimum width is the sum of those weights, so the wrapper
            // scrolls when the viewport cannot provide the full content budget.
            className: "w-full table-fixed divide-y divide-border text-left text-sm",
            style: {
                minWidth: `${minWidthPx}px`
            }
        },
        React.createElement(
            "thead",
            { className: "bg-background/50 text-fg-muted font-medium" },
            ...table.getHeaderGroups().map((headerGroup) =>
                React.createElement(
                    "tr",
                    { key: headerGroup.id },
                    headerGroup.headers.map((header) => {
                        const col = header.column;
                        const spec = specById.get(col.id)!;
                        const headerContent = flexRender(col.columnDef.header, header.getContext());
                        return React.createElement(
                            "th",
                            {
                                key: header.id,
                                scope: "col",
                                ...(spec.headerHelp !== undefined && { "aria-label": spec.headerText }),
                                // A header is a label, not a value: it wraps rather than
                                // truncating. Column widths are relative, so at a narrower
                                // viewport a single header can lose the few pixels it needs to
                                // fit on one line, and "CONVERGEN…" tells an operator less than
                                // two short lines do.
                                //
                                // `break-words` is `overflow-wrap: break-word`, which is exactly
                                // the two rules the target state asks for (see
                                // `docs/autodev-console-target-state.md`, "Tables"): a header
                                // wraps at word boundaries, and a single word that cannot fit
                                // its column anyway breaks rather than hiding which column it
                                // labels. It is deliberately not `break-all`, which would also
                                // split a multi-word header mid-word.
                                //
                                // This replaced `break-normal`, on the reasoning that a split
                                // label ("CONVERGENC E") reads as a rendering fault. That
                                // reasoning contradicts the spec, which names the split as the
                                // preferred outcome to the alternative -- an ellipsis or a spill
                                // that leaves the operator unable to tell which column is which.
                                // The width is still the real fix, and the spec says so first:
                                // "A column's weight must be large enough for its own header."
                                // This class is the floor under that rule, not a substitute.
                                //
                                // Measured across every table route at 1440/1024/768/390, no
                                // header currently needs to break, so this changes no rendered
                                // output today; it decides what happens when a column is
                                // rebalanced into a header too wide for its share.
                                className: "px-4 py-2.5 text-xs uppercase leading-tight tracking-wider break-words",
                                style: spec.widthStyle
                            },
                            // The label and its help control stay in one group, so the control
                            // remains beside the label when the label wraps. Its explanation
                            // opens in a body portal and does not change the header's geometry.
                            React.createElement(
                                "span",
                                {
                                    className: "flex items-start gap-1.5",
                                    "data-column-header": col.id
                                },
                                React.createElement(
                                    "span",
                                    {
                                        // The label has to be allowed to shrink below its own
                                        // min-content width, or the flex row cannot narrow with
                                        // its column.
                                        //
                                        // A flex item's automatic minimum size is its min-content
                                        // size, and `overflow-wrap: break-word` -- which is what
                                        // the header's `break-words` sets -- does not reduce that
                                        // size: only `overflow-wrap: anywhere` does. So a header
                                        // that is one long word ("AVAILABILITY") cannot shrink at
                                        // all, and a column too narrow for it clips the word
                                        // instead of breaking it. That is the one case the
                                        // acceptance measures: the provider detail's model table
                                        // clipped its availability header by 23px at 390px.
                                        //
                                        // `min-w-0` makes the label shrinkable, so the inherited
                                        // `break-words` can break the word and the header wraps --
                                        // the same thing it did when the label was the header's
                                        // own text. The help control beside it carries
                                        // `shrink-0`, so it keeps its size while the label takes
                                        // what is left.
                                        className: "min-w-0",
                                        "data-column-label": col.id
                                    },
                                    headerContent
                                ),
                                spec.headerHelp === undefined
                                    ? null
                                    : React.createElement(ColumnHelp, {
                                          columnId: col.id,
                                          headerText: spec.headerText,
                                          explanation: spec.headerHelp
                                      })
                            )
                        );
                    })
                )
            )
        ),
        React.createElement(
            "tbody",
            { className: "divide-y divide-border text-fg" },
            table.getRowModel().rows.map((row) => {
                const cells = row.getAllCells();
                const cellElements: React.JSX.Element[] = [];
                let cellIndex = 0;
                for (const cell of cells) {
                    const candidate = specs[cellIndex];
                    cellIndex += 1;
                    const spec = candidate?.id === cell.column.id ? candidate : specById.get(cell.column.id)!;
                    const content = cellContent(cell, spec);
                    // Truncation removes information, so a truncating cell keeps
                    // the whole value on its hover title. Without this the
                    // operator's only copy of a 60-character scope is the first
                    // 20 pixels of it. The text is derived from the cell's own
                    // nodes, so a cell built from spans, chips or links is covered
                    // by the same rule as one holding a bare string.
                    let hover = spec.cellTitle?.(row.original);
                    if (hover === undefined && spec.isTruncated) {
                        hover = truncatingCellTitleFromNode(content);
                    }
                    cellElements.push(
                        React.createElement(
                            spec.cellTag,
                            buildBodyCellProperties(cell.id, spec, hover),
                            spec.clampClassName === null ? content : React.createElement("div", { className: spec.clampClassName }, content)
                        )
                    );
                }
                return React.createElement(
                    "tr",
                    {
                        key: row.id,
                        className: "transition-colors"
                    },
                    cellElements
                );
            })
        )
    );
    return React.createElement("div", tableRegionProperties, tableElement);
}
