import { useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { ChevronLeft, ChevronRight, Plus, RotateCcw, Save, Trash2, X } from "lucide-react";
import {
  addPdfColumn,
  assignTokenToColumnIndex,
  MAX_PDF_COLUMNS,
  MIN_PDF_COLUMNS,
  MIN_PDF_COLUMN_WIDTH_RATIO,
  removePdfColumn,
  renamePdfColumn,
  updatePdfColumnBoundary,
  type PdfColumnLayout,
  type PdfPositionedLine,
} from "@/lib/pdf-table";
import { Button } from "@/components/ui/button";

const SAMPLE_PAGE_SIZE = 14;
const KEYBOARD_STEP = 0.005; // 0.5%
const KEYBOARD_SHIFT_STEP = 0.02; // 2.0%

interface ColumnPalette {
  bandBg: string;
  bandBorder: string;
  headerBg: string;
  handleBg: string;
  badgeText: string;
}

const COLUMN_PALETTES: readonly ColumnPalette[] = [
  {
    bandBg: "bg-blue-500/8 dark:bg-blue-400/10",
    bandBorder: "border-blue-500/35",
    headerBg: "bg-blue-500/12 text-blue-900 dark:text-blue-200",
    handleBg: "bg-blue-600 hover:bg-blue-500",
    badgeText: "text-blue-700 dark:text-blue-300",
  },
  {
    bandBg: "bg-emerald-500/8 dark:bg-emerald-400/10",
    bandBorder: "border-emerald-500/35",
    headerBg: "bg-emerald-500/12 text-emerald-900 dark:text-emerald-200",
    handleBg: "bg-emerald-600 hover:bg-emerald-500",
    badgeText: "text-emerald-700 dark:text-emerald-300",
  },
  {
    bandBg: "bg-amber-500/10 dark:bg-amber-400/10",
    bandBorder: "border-amber-500/40",
    headerBg: "bg-amber-500/15 text-amber-950 dark:text-amber-200",
    handleBg: "bg-amber-600 hover:bg-amber-500",
    badgeText: "text-amber-800 dark:text-amber-300",
  },
  {
    bandBg: "bg-violet-500/8 dark:bg-violet-400/10",
    bandBorder: "border-violet-500/35",
    headerBg: "bg-violet-500/12 text-violet-900 dark:text-violet-200",
    handleBg: "bg-violet-600 hover:bg-violet-500",
    badgeText: "text-violet-700 dark:text-violet-300",
  },
  {
    bandBg: "bg-cyan-500/8 dark:bg-cyan-400/10",
    bandBorder: "border-cyan-500/35",
    headerBg: "bg-cyan-500/12 text-cyan-900 dark:text-cyan-200",
    handleBg: "bg-cyan-600 hover:bg-cyan-500",
    badgeText: "text-cyan-700 dark:text-cyan-300",
  },
  {
    bandBg: "bg-rose-500/8 dark:bg-rose-400/10",
    bandBorder: "border-rose-500/35",
    headerBg: "bg-rose-500/12 text-rose-900 dark:text-rose-200",
    handleBg: "bg-rose-600 hover:bg-rose-500",
    badgeText: "text-rose-700 dark:text-rose-300",
  },
];

export interface PdfColumnEditorProps {
  lines: readonly PdfPositionedLine[];
  layout: PdfColumnLayout;
  colRoleMap: ReadonlyMap<number, string>;
  validRowCount: number;
  errorRowCount: number;
  hasSavedPdfLayout: boolean;
  usedSavedPdfLayout: boolean;
  canSaveLayoutNow: boolean;
  savingLayoutNow: boolean;
  clearingSavedLayout: boolean;
  onChangeLayout: (next: PdfColumnLayout) => void;
  onCommitLayout: (next: PdfColumnLayout) => void;
  onResetAutoDetect: () => void;
  onSaveLayoutNow?: (() => void) | undefined;
  onClearSavedLayout?: (() => void) | undefined;
}

interface ActiveDrag {
  colIndex: number;
  edge: "start" | "end";
}

export function PdfColumnEditor({
  lines,
  layout,
  colRoleMap,
  validRowCount,
  errorRowCount,
  hasSavedPdfLayout,
  usedSavedPdfLayout,
  canSaveLayoutNow,
  savingLayoutNow,
  clearingSavedLayout,
  onChangeLayout,
  onCommitLayout,
  onResetAutoDetect,
  onSaveLayoutNow,
  onClearSavedLayout,
}: PdfColumnEditorProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const latestLayoutRef = useRef<PdfColumnLayout>(layout);
  latestLayoutRef.current = layout;

  const [activeDrag, setActiveDrag] = useState<ActiveDrag | null>(null);
  const [sampleOffset, setSampleOffset] = useState(0);

  // Clamp sampleOffset cleanly when a new PDF with fewer lines is loaded.
  const maxOffset = Math.max(0, lines.length - SAMPLE_PAGE_SIZE);
  const safeOffset = Math.min(sampleOffset, maxOffset);

  const visibleLines = useMemo(
    () => lines.slice(safeOffset, safeOffset + SAMPLE_PAGE_SIZE),
    [lines, safeOffset],
  );

  // Count how many tokens in the visible sample fall outside every column range.
  const excludedTokenCount = useMemo(() => {
    let count = 0;
    for (const line of visibleLines) {
      for (const token of line.tokens) {
        if (assignTokenToColumnIndex(token, layout.columns) < 0) count++;
      }
    }
    return count;
  }, [visibleLines, layout.columns]);

  const ratioFromClientX = (clientX: number): number | null => {
    if (!Number.isFinite(clientX)) return null;
    const el = trackRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return null;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  const handlePointerDown = (
    e: PointerEvent<HTMLDivElement>,
    colIndex: number,
    edge: "start" | "end",
  ) => {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setActiveDrag({ colIndex, edge });
    const ratio = ratioFromClientX(e.clientX);
    if (ratio !== null) {
      const next = updatePdfColumnBoundary(latestLayoutRef.current, colIndex, edge, ratio);
      latestLayoutRef.current = next;
      onChangeLayout(next);
    }
  };

  const handlePointerMove = (
    e: PointerEvent<HTMLDivElement>,
    colIndex: number,
    edge: "start" | "end",
  ) => {
    if (!activeDrag || activeDrag.colIndex !== colIndex || activeDrag.edge !== edge) return;
    const ratio = ratioFromClientX(e.clientX);
    if (ratio === null) return;
    const next = updatePdfColumnBoundary(latestLayoutRef.current, colIndex, edge, ratio);
    if (next !== latestLayoutRef.current) {
      latestLayoutRef.current = next;
      onChangeLayout(next);
    }
  };

  const finishPointerDrag = (e: PointerEvent<HTMLDivElement>) => {
    if (!activeDrag) return;
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    }
    setActiveDrag(null);
    onCommitLayout(latestLayoutRef.current);
  };

  const handleHandleKeyDown = (
    e: KeyboardEvent<HTMLDivElement>,
    colIndex: number,
    edge: "start" | "end",
  ) => {
    const currentLayout = latestLayoutRef.current;
    const col = currentLayout.columns[colIndex];
    if (!col) return;
    const prev = colIndex > 0 ? currentLayout.columns[colIndex - 1] : null;
    const nextCol =
      colIndex + 1 < currentLayout.columns.length ? currentLayout.columns[colIndex + 1] : null;
    const step = e.shiftKey ? KEYBOARD_SHIFT_STEP : KEYBOARD_STEP;

    const current = edge === "start" ? col.startRatio : col.endRatio;
    const minBound =
      edge === "start" ? (prev?.endRatio ?? 0) : col.startRatio + MIN_PDF_COLUMN_WIDTH_RATIO;
    const maxBound =
      edge === "start" ? col.endRatio - MIN_PDF_COLUMN_WIDTH_RATIO : (nextCol?.startRatio ?? 1);

    let target: number | null = null;
    if (e.key === "ArrowLeft") target = current - step;
    else if (e.key === "ArrowRight") target = current + step;
    else if (e.key === "Home") target = minBound;
    else if (e.key === "End") target = maxBound;
    else return;

    e.preventDefault();
    const updated = updatePdfColumnBoundary(currentLayout, colIndex, edge, target);
    latestLayoutRef.current = updated;
    onChangeLayout(updated);
    onCommitLayout(updated);
  };

  const handleAddColumn = () => {
    const next = addPdfColumn(layout);
    if (next === layout) return;
    latestLayoutRef.current = next;
    onChangeLayout(next);
    onCommitLayout(next);
  };

  const handleRemoveColumn = (colIndex: number) => {
    const next = removePdfColumn(layout, colIndex);
    if (next === layout) return;
    latestLayoutRef.current = next;
    onChangeLayout(next);
    onCommitLayout(next);
  };

  const handleRenameColumn = (colIndex: number, value: string) => {
    const next = renamePdfColumn(layout, colIndex, value);
    latestLayoutRef.current = next;
    onChangeLayout(next);
  };

  const rulerTicks = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100];

  return (
    <div
      data-testid="pdf-column-editor"
      className="space-y-3 rounded-md border bg-background p-3.5"
    >
      {/* Header & actions */}
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-sm font-semibold text-foreground">
              Limites visuais das colunas do PDF
            </h4>
            {usedSavedPdfLayout && (
              <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-primary">
                Layout salvo desta conta
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            Arraste o <strong>início</strong> (borda esquerda) e o <strong>fim</strong> (borda
            direita) de cada coluna ou use as setas do teclado. A prévia abaixo atualiza na hora;
            textos fora das faixas são ignorados.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 whitespace-nowrap text-xs"
            disabled={layout.columns.length >= MAX_PDF_COLUMNS}
            onClick={handleAddColumn}
          >
            <Plus className="mr-1 size-3.5" />
            Adicionar coluna
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 whitespace-nowrap text-xs"
            onClick={onResetAutoDetect}
          >
            <RotateCcw className="mr-1 size-3.5" />
            Restaurar detecção automática
          </Button>
          {onSaveLayoutNow && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-7 whitespace-nowrap text-xs"
              disabled={!canSaveLayoutNow || savingLayoutNow}
              onClick={onSaveLayoutNow}
            >
              <Save className="mr-1 size-3.5" />
              {savingLayoutNow ? "Salvando..." : "Salvar layout agora"}
            </Button>
          )}
          {hasSavedPdfLayout && onClearSavedLayout && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 whitespace-nowrap text-xs text-muted-foreground hover:text-destructive"
              disabled={clearingSavedLayout}
              onClick={onClearSavedLayout}
            >
              <Trash2 className="mr-1 size-3.5" />
              {clearingSavedLayout ? "Removendo..." : "Esquecer layout salvo"}
            </Button>
          )}
        </div>
      </div>

      {/* Live status & sample pagination */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div
          aria-live="polite"
          data-testid="pdf-editor-live-counts"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground tabular-nums"
        >
          <span>
            <strong className="font-mono text-foreground">{layout.columns.length}</strong> coluna
            {layout.columns.length === 1 ? "" : "s"}
          </span>
          <span>
            Válidos:{" "}
            <strong className="font-mono text-emerald-700 dark:text-emerald-400">
              {validRowCount}
            </strong>
          </span>
          <span>
            Inválidos/incompletos:{" "}
            <strong
              className={`font-mono ${errorRowCount > 0 ? "text-destructive" : "text-foreground"}`}
            >
              {errorRowCount}
            </strong>
          </span>
          {excludedTokenCount > 0 && (
            <span className="text-amber-700 dark:text-amber-300">
              {excludedTokenCount} trecho{excludedTokenCount === 1 ? "" : "s"} fora das faixas
              (ignorado{excludedTokenCount === 1 ? "" : "s"})
            </span>
          )}
        </div>

        {lines.length > SAMPLE_PAGE_SIZE && (
          <div className="flex items-center gap-1.5 text-muted-foreground tabular-nums">
            <span>
              Amostra: linhas {safeOffset + 1}–
              {Math.min(lines.length, safeOffset + SAMPLE_PAGE_SIZE)} de {lines.length}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 w-6 p-0"
              disabled={safeOffset === 0}
              aria-label="Linhas anteriores da amostra"
              onClick={() => setSampleOffset((prev) => Math.max(0, prev - SAMPLE_PAGE_SIZE))}
            >
              <ChevronLeft className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 w-6 p-0"
              disabled={safeOffset >= maxOffset}
              aria-label="Próximas linhas da amostra"
              onClick={() =>
                setSampleOffset((prev) => Math.min(maxOffset, prev + SAMPLE_PAGE_SIZE))
              }
            >
              <ChevronRight className="size-3.5" />
            </Button>
          </div>
        )}
      </div>

      {/* Interactive ruler + positioned sample canvas */}
      <div className="overflow-x-auto rounded-md border bg-muted/15">
        <div className="min-w-[680px] select-none">
          {/* Percentage scale bar */}
          <div className="relative h-5 border-b bg-muted/40 font-mono text-[10px] text-muted-foreground">
            {rulerTicks.map((pct) => (
              <div
                key={pct}
                style={{ left: `${pct}%` }}
                className={`absolute top-0 flex h-full flex-col justify-between ${
                  pct === 100 ? "-translate-x-full" : pct > 0 ? "-translate-x-1/2" : ""
                }`}
              >
                <span className="px-0.5 leading-4">{pct}%</span>
              </div>
            ))}
          </div>

          {/* Column header strip (editable labels + remove action) */}
          <div className="relative h-14 border-b bg-background/80">
            {layout.columns.map((col, idx) => {
              const palette = COLUMN_PALETTES[idx % COLUMN_PALETTES.length]!;
              const role = colRoleMap.get(idx);
              const leftPct = col.startRatio * 100;
              const widthPct = Math.max(2, (col.endRatio - col.startRatio) * 100);
              return (
                <div
                  key={col.id}
                  style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                  className={`absolute inset-y-1 flex flex-col justify-between overflow-hidden rounded-sm border px-1.5 py-0.5 ${palette.headerBg} ${palette.bandBorder}`}
                >
                  <div className="flex items-center justify-between gap-1">
                    <input
                      type="text"
                      value={col.label}
                      aria-label={`Nome da coluna ${idx + 1}`}
                      onChange={(e) => handleRenameColumn(idx, e.target.value)}
                      onBlur={() => onCommitLayout(latestLayoutRef.current)}
                      className="min-w-0 flex-1 truncate bg-transparent text-[11px] font-semibold outline-none focus:rounded focus:bg-background/90 focus:px-1"
                    />
                    {layout.columns.length > MIN_PDF_COLUMNS && (
                      <button
                        type="button"
                        aria-label={`Remover coluna ${idx + 1} (${col.label})`}
                        title={`Remover coluna ${col.label}`}
                        onClick={() => handleRemoveColumn(idx)}
                        className="shrink-0 rounded p-0.5 opacity-70 transition-opacity hover:bg-background/60 hover:opacity-100"
                      >
                        <X className="size-3" />
                      </button>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-1 truncate font-mono text-[10px] opacity-85 tabular-nums">
                    <span className="truncate">
                      Col {idx + 1}
                      {role ? ` · ${role}` : ""}
                    </span>
                    <span className="hidden sm:inline">
                      {Math.round(col.startRatio * 100)}–{Math.round(col.endRatio * 100)}%
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Interactive canvas: positioned PDF tokens + column band overlays + independent start/end handles */}
          <div ref={trackRef} data-testid="pdf-column-track" className="relative py-1.5">
            {/* Column tinted overlays (behind text) */}
            {layout.columns.map((col, idx) => {
              const palette = COLUMN_PALETTES[idx % COLUMN_PALETTES.length]!;
              const leftPct = col.startRatio * 100;
              const widthPct = Math.max(0.5, (col.endRatio - col.startRatio) * 100);
              return (
                <div
                  key={`band-${col.id}`}
                  aria-hidden="true"
                  style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                  className={`pointer-events-none absolute inset-y-0 border-x ${palette.bandBg} ${palette.bandBorder}`}
                />
              );
            })}

            {/* Positioned PDF text lines */}
            <div className="relative z-10 space-y-0.5">
              {visibleLines.map((line, lineIdx) => (
                <div
                  key={`${line.page}-${line.y}-${lineIdx}`}
                  className="relative h-6 border-b border-border/30 last:border-b-0"
                >
                  {line.tokens.map((token, tIdx) => {
                    const assignedCol = assignTokenToColumnIndex(token, layout.columns);
                    const isExcluded = assignedCol < 0;
                    const leftPct = token.x0 * 100;
                    const widthPct = Math.max(1.2, (token.x1 - token.x0) * 100);
                    return (
                      <span
                        key={tIdx}
                        style={{ left: `${leftPct}%`, minWidth: `${widthPct}%` }}
                        title={
                          isExcluded
                            ? `${token.text} — fora das faixas de coluna (ignorado)`
                            : `${token.text} → Col ${assignedCol + 1} (${layout.columns[assignedCol]?.label ?? ""})`
                        }
                        className={`pointer-events-none absolute top-0.5 whitespace-nowrap font-mono text-[11px] leading-5 ${
                          isExcluded
                            ? "text-muted-foreground/45 line-through decoration-muted-foreground/50"
                            : token.isMonetary
                              ? "font-semibold text-foreground tabular-nums"
                              : "text-foreground/90"
                        }`}
                      >
                        {token.text}
                      </span>
                    );
                  })}
                </div>
              ))}
            </div>

            {/* Independent START & END drag handles (above text, pointer + touch + keyboard) */}
            {layout.columns.map((col, idx) => {
              const palette = COLUMN_PALETTES[idx % COLUMN_PALETTES.length]!;
              const prev = idx > 0 ? layout.columns[idx - 1] : null;
              const next = idx + 1 < layout.columns.length ? layout.columns[idx + 1] : null;
              const startMin = prev?.endRatio ?? 0;
              const startMax = col.endRatio - MIN_PDF_COLUMN_WIDTH_RATIO;
              const endMin = col.startRatio + MIN_PDF_COLUMN_WIDTH_RATIO;
              const endMax = next?.startRatio ?? 1;

              const isDraggingStart = activeDrag?.colIndex === idx && activeDrag.edge === "start";
              const isDraggingEnd = activeDrag?.colIndex === idx && activeDrag.edge === "end";

              return (
                <div key={`handles-${col.id}`}>
                  {/* START handle */}
                  <div
                    role="slider"
                    tabIndex={0}
                    data-testid={`pdf-handle-start-${idx}`}
                    aria-label={`Início da coluna ${idx + 1} (${col.label})`}
                    aria-valuemin={Math.round(startMin * 100)}
                    aria-valuemax={Math.round(startMax * 100)}
                    aria-valuenow={Math.round(col.startRatio * 100)}
                    aria-valuetext={`${(col.startRatio * 100).toFixed(1)}%`}
                    style={{ left: `${col.startRatio * 100}%` }}
                    onPointerDown={(e) => handlePointerDown(e, idx, "start")}
                    onPointerMove={(e) => handlePointerMove(e, idx, "start")}
                    onPointerUp={finishPointerDrag}
                    onPointerCancel={finishPointerDrag}
                    onKeyDown={(e) => handleHandleKeyDown(e, idx, "start")}
                    title={`Arraste o início da coluna ${idx + 1} (${col.label})`}
                    className={`group absolute inset-y-0 z-20 -ml-3 flex w-6 cursor-ew-resize touch-none items-start justify-center outline-none focus-visible:z-30`}
                  >
                    <span
                      className={`h-full w-0.5 transition-all ${palette.handleBg} ${
                        isDraggingStart ? "w-1 shadow-sm" : "group-focus-visible:w-1"
                      }`}
                    />
                    <span
                      className={`absolute top-1 left-1/2 flex h-4 w-3 -translate-x-1/2 items-center justify-center rounded-sm text-[9px] font-bold text-white shadow-xs transition-transform ${palette.handleBg} ${
                        isDraggingStart
                          ? "scale-110 ring-2 ring-ring"
                          : "group-focus-visible:ring-2 group-focus-visible:ring-ring"
                      }`}
                    >
                      [
                    </span>
                  </div>

                  {/* END handle */}
                  <div
                    role="slider"
                    tabIndex={0}
                    data-testid={`pdf-handle-end-${idx}`}
                    aria-label={`Fim da coluna ${idx + 1} (${col.label})`}
                    aria-valuemin={Math.round(endMin * 100)}
                    aria-valuemax={Math.round(endMax * 100)}
                    aria-valuenow={Math.round(col.endRatio * 100)}
                    aria-valuetext={`${(col.endRatio * 100).toFixed(1)}%`}
                    style={{ left: `${col.endRatio * 100}%` }}
                    onPointerDown={(e) => handlePointerDown(e, idx, "end")}
                    onPointerMove={(e) => handlePointerMove(e, idx, "end")}
                    onPointerUp={finishPointerDrag}
                    onPointerCancel={finishPointerDrag}
                    onKeyDown={(e) => handleHandleKeyDown(e, idx, "end")}
                    title={`Arraste o fim da coluna ${idx + 1} (${col.label})`}
                    className={`group absolute inset-y-0 z-20 -ml-3 flex w-6 cursor-ew-resize touch-none items-start justify-center outline-none focus-visible:z-30`}
                  >
                    <span
                      className={`h-full w-0.5 transition-all ${palette.handleBg} ${
                        isDraggingEnd ? "w-1 shadow-sm" : "group-focus-visible:w-1"
                      }`}
                    />
                    <span
                      className={`absolute bottom-1 left-1/2 flex h-4 w-3 -translate-x-1/2 items-center justify-center rounded-sm text-[9px] font-bold text-white shadow-xs transition-transform ${palette.handleBg} ${
                        isDraggingEnd
                          ? "scale-110 ring-2 ring-ring"
                          : "group-focus-visible:ring-2 group-focus-visible:ring-ring"
                      }`}
                    >
                      ]
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
