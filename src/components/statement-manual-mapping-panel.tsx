import { useMemo } from "react";
import { RotateCcw, Sparkles, Trash2 } from "lucide-react";
import type { PdfColumnLayout, PdfPositionedLine } from "@/lib/pdf-table";
import {
  resolveColumnMapping,
  type ColumnMapping,
  type StatementAmountMode,
} from "@/lib/statement-import";
import type { StatementSheetData } from "@/lib/read-statement-file";
import { PdfColumnEditor } from "@/components/pdf-column-editor";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

const NONE_COL = "__none__";
const MAX_SAMPLE_ROWS = 8;
const MAX_SAMPLE_COLS = 12;

export interface StatementManualMappingPanelProps {
  grid: string[][];
  mapping: ColumnMapping;
  sheets?: StatementSheetData[] | undefined;
  activeSheetName?: string | undefined;
  hasSavedMapping: boolean;
  usedSavedMapping: boolean;
  clearingSavedMapping: boolean;
  onChangeMapping: (patch: Partial<ColumnMapping>) => void;
  onResetAutoDetect: () => void;
  onClearSavedMapping: () => void;
  onSelectSheet: (sheetName: string) => void;
  /** Optional interactive PDF column boundary editor props (shown only for PDF files). */
  pdfPositionedLines?: readonly PdfPositionedLine[] | undefined;
  pdfLayout?: PdfColumnLayout | null | undefined;
  pdfValidRowCount?: number | undefined;
  pdfErrorRowCount?: number | undefined;
  hasSavedPdfLayout?: boolean | undefined;
  usedSavedPdfLayout?: boolean | undefined;
  canSavePdfLayoutNow?: boolean | undefined;
  savingPdfLayoutNow?: boolean | undefined;
  onChangePdfLayout?: ((next: PdfColumnLayout) => void) | undefined;
  onCommitPdfLayout?: ((next: PdfColumnLayout) => void) | undefined;
  onSavePdfLayoutNow?: (() => void) | undefined;
}

export function StatementManualMappingPanel({
  grid,
  mapping,
  sheets,
  activeSheetName,
  hasSavedMapping,
  usedSavedMapping,
  clearingSavedMapping,
  onChangeMapping,
  onResetAutoDetect,
  onClearSavedMapping,
  onSelectSheet,
  pdfPositionedLines,
  pdfLayout,
  pdfValidRowCount = 0,
  pdfErrorRowCount = 0,
  hasSavedPdfLayout = false,
  usedSavedPdfLayout = false,
  canSavePdfLayoutNow = false,
  savingPdfLayoutNow = false,
  onChangePdfLayout,
  onCommitPdfLayout,
  onSavePdfLayoutNow,
}: StatementManualMappingPanelProps) {
  const resolved = useMemo(() => resolveColumnMapping(mapping), [mapping]);

  const maxCols = useMemo(() => {
    const gridMax = Math.max(0, ...grid.slice(0, 30).map((r) => r.length));
    return Math.max(gridMax, pdfLayout?.columns.length ?? 0);
  }, [grid, pdfLayout]);

  const columnOptions = useMemo(() => {
    const headerRow = resolved.headerRowIndex >= 0 ? (grid[resolved.headerRowIndex] ?? []) : [];
    return Array.from({ length: maxCols }, (_, i) => {
      const pdfLabel = pdfLayout?.columns[i]?.label?.trim();
      const headerCell = headerRow[i]?.trim();
      const title = pdfLabel || headerCell;
      return {
        index: i,
        label: title ? `Col ${i + 1} — ${title.slice(0, 36)}` : `Coluna ${i + 1}`,
      };
    });
  }, [grid, maxCols, pdfLayout, resolved.headerRowIndex]);

  const colRoleMap = useMemo(() => {
    const roles = new Map<number, string>();
    const addRole = (idx: number, label: string) => {
      if (idx < 0) return;
      const prev = roles.get(idx);
      roles.set(idx, prev ? `${prev} / ${label}` : label);
    };
    addRole(resolved.dateCol, "Data");
    addRole(resolved.descriptionCol, "Descrição");
    addRole(resolved.historyCol, "Histórico");
    if (resolved.amountMode === "signed") {
      addRole(resolved.amountCol, resolved.invertSign ? "Valor (inv.)" : "Valor");
    } else if (resolved.amountMode === "split") {
      addRole(resolved.debitCol, "Débito");
      addRole(resolved.creditCol, "Crédito");
    } else {
      addRole(resolved.amountCol, "Valor");
      addRole(resolved.typeCol, "Tipo D/C");
    }
    addRole(resolved.balanceCol, "Saldo");
    addRole(resolved.externalIdCol, "ID");
    return roles;
  }, [resolved]);

  const sampleRows = useMemo(() => grid.slice(0, MAX_SAMPLE_ROWS), [grid]);
  const visibleSampleCols = Math.min(maxCols, MAX_SAMPLE_COLS);

  const handleAmountModeChange = (mode: StatementAmountMode) => {
    if (mode === resolved.amountMode) return;
    if (mode === "signed") {
      const fallbackAmount =
        resolved.amountCol >= 0
          ? resolved.amountCol
          : resolved.debitCol >= 0
            ? resolved.debitCol
            : resolved.creditCol >= 0
              ? resolved.creditCol
              : Math.min(2, Math.max(0, maxCols - 1));
      onChangeMapping({
        amountMode: "signed",
        amountCol: fallbackAmount,
        debitCol: -1,
        creditCol: -1,
        typeCol: -1,
      });
      return;
    }
    if (mode === "split") {
      const defaultDebit =
        resolved.debitCol >= 0
          ? resolved.debitCol
          : resolved.amountCol >= 0
            ? resolved.amountCol
            : Math.min(2, Math.max(0, maxCols - 1));
      const defaultCredit =
        resolved.creditCol >= 0
          ? resolved.creditCol
          : defaultDebit + 1 < maxCols
            ? defaultDebit + 1
            : -1;
      onChangeMapping({
        amountMode: "split",
        amountCol: -1,
        debitCol: defaultDebit,
        creditCol: defaultCredit,
        typeCol: -1,
        invertSign: false,
      });
      return;
    }
    // type_col
    const fallbackAmount =
      resolved.amountCol >= 0
        ? resolved.amountCol
        : resolved.debitCol >= 0
          ? resolved.debitCol
          : Math.min(2, Math.max(0, maxCols - 1));
    const fallbackType =
      resolved.typeCol >= 0
        ? resolved.typeCol
        : (Array.from({ length: maxCols }, (_, i) => i).find(
            (i) =>
              i !== resolved.dateCol &&
              i !== resolved.descriptionCol &&
              i !== fallbackAmount &&
              i !== resolved.balanceCol,
          ) ?? -1);
    onChangeMapping({
      amountMode: "type_col",
      amountCol: fallbackAmount,
      debitCol: -1,
      creditCol: -1,
      typeCol: fallbackType,
      invertSign: false,
    });
  };

  const hasPdfEditor = Boolean(
    pdfPositionedLines &&
    pdfPositionedLines.length > 0 &&
    pdfLayout &&
    onChangePdfLayout &&
    onCommitPdfLayout,
  );

  return (
    <div className="space-y-4 rounded-md border bg-muted/20 p-4">
      {/* Header & quick actions */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-0.5">
          <h3 className="text-sm font-semibold text-foreground">Mapeamento manual de colunas</h3>
          <p className="text-xs text-muted-foreground">
            {hasPdfEditor
              ? "Ajuste o início e o fim das colunas do PDF acima e escolha o papel de cada coluna abaixo. A prévia atualiza instantaneamente."
              : "Escolha a linha de cabeçalho, o formato do valor e as colunas do extrato. A prévia abaixo atualiza instantaneamente."}
            {usedSavedMapping && " Layout salvo desta conta aplicado."}
          </p>
        </div>

        {!hasPdfEditor && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 whitespace-nowrap shrink-0 text-xs"
              onClick={onResetAutoDetect}
            >
              <RotateCcw className="mr-1.5 size-3.5" />
              Detectar automaticamente
            </Button>
            {hasSavedMapping && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 whitespace-nowrap shrink-0 text-xs text-muted-foreground hover:text-destructive"
                disabled={clearingSavedMapping}
                onClick={onClearSavedMapping}
              >
                <Trash2 className="mr-1.5 size-3.5" />
                {clearingSavedMapping ? "Removendo..." : "Esquecer layout salvo"}
              </Button>
            )}
          </div>
        )}
      </div>

      {/* Interactive PDF Column Boundary Editor */}
      {hasPdfEditor &&
        pdfPositionedLines &&
        pdfLayout &&
        onChangePdfLayout &&
        onCommitPdfLayout && (
          <PdfColumnEditor
            lines={pdfPositionedLines}
            layout={pdfLayout}
            colRoleMap={colRoleMap}
            validRowCount={pdfValidRowCount}
            errorRowCount={pdfErrorRowCount}
            hasSavedPdfLayout={hasSavedPdfLayout || hasSavedMapping}
            usedSavedPdfLayout={usedSavedPdfLayout}
            canSaveLayoutNow={canSavePdfLayoutNow}
            savingLayoutNow={savingPdfLayoutNow}
            clearingSavedLayout={clearingSavedMapping}
            onChangeLayout={onChangePdfLayout}
            onCommitLayout={onCommitPdfLayout}
            onResetAutoDetect={onResetAutoDetect}
            onSaveLayoutNow={onSavePdfLayoutNow}
            onClearSavedLayout={onClearSavedMapping}
          />
        )}

      {/* Multi-sheet Excel selector */}
      {sheets && sheets.length > 1 && (
        <div className="flex flex-wrap items-center gap-3 rounded-md border bg-background px-3 py-2">
          <Label htmlFor="statement-sheet-select" className="text-xs font-medium whitespace-nowrap">
            Aba da planilha ({sheets.length} disponíveis):
          </Label>
          <Select value={activeSheetName ?? sheets[0]?.name ?? ""} onValueChange={onSelectSheet}>
            <SelectTrigger id="statement-sheet-select" className="h-8 w-64 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {sheets.map((s) => (
                <SelectItem key={s.name} value={s.name}>
                  {s.name} ({s.grid.length} linha{s.grid.length === 1 ? "" : "s"})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      {/* Compact raw grid preview */}
      {sampleRows.length > 0 && visibleSampleCols > 0 && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              Amostra do arquivo ({sampleRows.length} de {grid.length} linhas) · clique em uma linha
              para defini-la como cabeçalho
            </span>
            {maxCols > MAX_SAMPLE_COLS && (
              <span>
                Mostrando {MAX_SAMPLE_COLS} de {maxCols} colunas
              </span>
            )}
          </div>
          <div className="overflow-x-auto rounded-md border bg-background">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/40">
                  <TableHead className="h-8 w-14 whitespace-nowrap text-[11px]">Linha</TableHead>
                  {Array.from({ length: visibleSampleCols }, (_, colIdx) => {
                    const role = colRoleMap.get(colIdx);
                    return (
                      <TableHead key={colIdx} className="h-8 whitespace-nowrap text-[11px]">
                        <span>Col {colIdx + 1}</span>
                        {role && <span className="ml-1 font-semibold text-primary">· {role}</span>}
                      </TableHead>
                    );
                  })}
                </TableRow>
              </TableHeader>
              <TableBody>
                {sampleRows.map((row, rowIdx) => {
                  const isHeader = rowIdx === resolved.headerRowIndex;
                  return (
                    <TableRow
                      key={rowIdx}
                      onClick={() => onChangeMapping({ headerRowIndex: rowIdx })}
                      className={`cursor-pointer text-xs transition-colors ${
                        isHeader ? "bg-primary/10 font-medium" : "hover:bg-muted/40"
                      }`}
                      title={`Clique para usar a linha ${rowIdx + 1} como cabeçalho`}
                    >
                      <TableCell className="h-8 whitespace-nowrap py-1 font-mono text-[11px] text-muted-foreground tabular-nums">
                        L{rowIdx + 1}
                        {isHeader ? " ★" : ""}
                      </TableCell>
                      {Array.from({ length: visibleSampleCols }, (_, colIdx) => (
                        <TableCell
                          key={colIdx}
                          className="h-8 max-w-[180px] truncate py-1 font-mono text-[11px]"
                        >
                          {row[colIdx] || <span className="text-muted-foreground/40">—</span>}
                        </TableCell>
                      ))}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      {/* Amount mode segmented control */}
      <div className="space-y-1.5">
        <Label className="text-xs font-medium">Formato do valor e sinal (entrada / saída)</Label>
        <div
          role="group"
          aria-label="Formato do valor no arquivo"
          className="inline-flex flex-wrap gap-1 rounded-md border bg-background p-1"
        >
          <button
            type="button"
            onClick={() => handleAmountModeChange("signed")}
            className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
              resolved.amountMode === "signed"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Coluna única com sinal (+/-)
          </button>
          <button
            type="button"
            onClick={() => handleAmountModeChange("split")}
            className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
              resolved.amountMode === "split"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Débito e Crédito separados
          </button>
          <button
            type="button"
            onClick={() => handleAmountModeChange("type_col")}
            className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
              resolved.amountMode === "type_col"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Valor + Coluna de Tipo (D/C)
          </button>
        </div>
      </div>

      {/* Column dropdowns */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1">
          <Label className="text-xs">Linha de cabeçalho</Label>
          <Select
            value={String(resolved.headerRowIndex)}
            onValueChange={(v) => onChangeMapping({ headerRowIndex: Number(v) })}
          >
            <SelectTrigger className="h-8 bg-background text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="-1">Sem cabeçalho (linha 1 é dado)</SelectItem>
              {grid.slice(0, 25).map((r, idx) => (
                <SelectItem key={idx} value={String(idx)}>
                  Linha {idx + 1}: {r.filter(Boolean).slice(0, 3).join(" · ").slice(0, 42)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-1">
          <Label className="text-xs">Coluna Data</Label>
          <Select
            value={String(resolved.dateCol)}
            onValueChange={(v) => onChangeMapping({ dateCol: Number(v) })}
          >
            <SelectTrigger className="h-8 bg-background text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {columnOptions.map((c) => (
                <SelectItem key={c.index} value={String(c.index)}>
                  {c.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-1">
          <Label className="text-xs">Coluna Descrição</Label>
          <Select
            value={String(resolved.descriptionCol)}
            onValueChange={(v) => onChangeMapping({ descriptionCol: Number(v) })}
          >
            <SelectTrigger className="h-8 bg-background text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {columnOptions.map((c) => (
                <SelectItem key={c.index} value={String(c.index)}>
                  {c.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {resolved.amountMode === "signed" && (
          <div className="space-y-1">
            <Label className="text-xs">Coluna Valor (com sinal)</Label>
            <Select
              value={resolved.amountCol >= 0 ? String(resolved.amountCol) : NONE_COL}
              onValueChange={(v) => onChangeMapping({ amountCol: v === NONE_COL ? -1 : Number(v) })}
            >
              <SelectTrigger className="h-8 bg-background text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE_COL}>Nenhuma</SelectItem>
                {columnOptions.map((c) => (
                  <SelectItem key={c.index} value={String(c.index)}>
                    {c.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}

        {resolved.amountMode === "split" && (
          <>
            <div className="space-y-1">
              <Label className="text-xs">Coluna Débito (Saída)</Label>
              <Select
                value={resolved.debitCol >= 0 ? String(resolved.debitCol) : NONE_COL}
                onValueChange={(v) =>
                  onChangeMapping({ debitCol: v === NONE_COL ? -1 : Number(v) })
                }
              >
                <SelectTrigger className="h-8 bg-background text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE_COL}>Nenhuma</SelectItem>
                  {columnOptions.map((c) => (
                    <SelectItem key={c.index} value={String(c.index)}>
                      {c.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <Label className="text-xs">Coluna Crédito (Entrada)</Label>
              <Select
                value={resolved.creditCol >= 0 ? String(resolved.creditCol) : NONE_COL}
                onValueChange={(v) =>
                  onChangeMapping({ creditCol: v === NONE_COL ? -1 : Number(v) })
                }
              >
                <SelectTrigger className="h-8 bg-background text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE_COL}>Nenhuma</SelectItem>
                  {columnOptions.map((c) => (
                    <SelectItem key={c.index} value={String(c.index)}>
                      {c.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </>
        )}

        {resolved.amountMode === "type_col" && (
          <>
            <div className="space-y-1">
              <Label className="text-xs">Coluna Valor</Label>
              <Select
                value={resolved.amountCol >= 0 ? String(resolved.amountCol) : NONE_COL}
                onValueChange={(v) =>
                  onChangeMapping({ amountCol: v === NONE_COL ? -1 : Number(v) })
                }
              >
                <SelectTrigger className="h-8 bg-background text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE_COL}>Nenhuma</SelectItem>
                  {columnOptions.map((c) => (
                    <SelectItem key={c.index} value={String(c.index)}>
                      {c.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <Label className="text-xs">Coluna Tipo (D/C ou Entrada/Saída)</Label>
              <Select
                value={resolved.typeCol >= 0 ? String(resolved.typeCol) : NONE_COL}
                onValueChange={(v) => onChangeMapping({ typeCol: v === NONE_COL ? -1 : Number(v) })}
              >
                <SelectTrigger className="h-8 bg-background text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE_COL}>Selecione...</SelectItem>
                  {columnOptions.map((c) => (
                    <SelectItem key={c.index} value={String(c.index)}>
                      {c.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </>
        )}

        <div className="space-y-1">
          <Label className="text-xs">Coluna Histórico (opcional)</Label>
          <Select
            value={resolved.historyCol >= 0 ? String(resolved.historyCol) : NONE_COL}
            onValueChange={(v) => onChangeMapping({ historyCol: v === NONE_COL ? -1 : Number(v) })}
          >
            <SelectTrigger className="h-8 bg-background text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE_COL}>Nenhuma</SelectItem>
              {columnOptions.map((c) => (
                <SelectItem key={c.index} value={String(c.index)}>
                  {c.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-1">
          <Label className="text-xs">Coluna Saldo (opcional)</Label>
          <Select
            value={resolved.balanceCol >= 0 ? String(resolved.balanceCol) : NONE_COL}
            onValueChange={(v) => onChangeMapping({ balanceCol: v === NONE_COL ? -1 : Number(v) })}
          >
            <SelectTrigger className="h-8 bg-background text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE_COL}>Nenhuma</SelectItem>
              {columnOptions.map((c) => (
                <SelectItem key={c.index} value={String(c.index)}>
                  {c.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-1">
          <Label className="text-xs">Coluna ID da operação (opcional)</Label>
          <Select
            value={resolved.externalIdCol >= 0 ? String(resolved.externalIdCol) : NONE_COL}
            onValueChange={(v) =>
              onChangeMapping({ externalIdCol: v === NONE_COL ? -1 : Number(v) })
            }
          >
            <SelectTrigger className="h-8 bg-background text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE_COL}>Nenhuma</SelectItem>
              {columnOptions.map((c) => (
                <SelectItem key={c.index} value={String(c.index)}>
                  {c.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* Invert sign toggle (only in signed mode) + auto-save note */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3 text-xs">
        {resolved.amountMode === "signed" ? (
          <label className="flex cursor-pointer items-center gap-2 text-foreground">
            <Checkbox
              checked={resolved.invertSign}
              onCheckedChange={(v) => onChangeMapping({ invertSign: Boolean(v) })}
            />
            <span>
              Inverter sinais (tratar valores positivos como saída e negativos como entrada)
            </span>
          </label>
        ) : (
          <span className="text-muted-foreground">
            {resolved.amountMode === "split"
              ? "Valores na coluna Débito entram como saída (-) e na coluna Crédito como entrada (+)."
              : "Aceita D/C, Débito/Crédito, Entrada/Saída ou +/- na coluna de Tipo."}
          </span>
        )}
        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
          <Sparkles className="size-3.5" />
          Salvo automaticamente para esta conta ao confirmar
        </span>
      </div>
    </div>
  );
}
