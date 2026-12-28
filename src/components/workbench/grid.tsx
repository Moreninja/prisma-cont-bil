import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Copy,
  Download,
  FileSpreadsheet,
  Printer,
  Search,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { iso, sum } from "@/lib/books";
import { compileSearchQuery, matchesSearchQuery } from "@/lib/amount-search";
import { normalizeText } from "@/lib/format";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { money, type Props } from "./model";

export function Accounts({ x }: Props) {
  return x.analytic.map((a) => (
    <option key={a.id} value={a.id}>
      {a.code} · {a.description}
    </option>
  ));
}

export function Metrics({ values }: { values: Record<string, ReactNode> }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
      {Object.entries(values).map(([k, v]) => (
        <div
          className="rounded-2xl border border-border/80 bg-card p-5 shadow-[0_1px_2px_rgba(15,23,42,0.04)]"
          key={k}
        >
          <div className="text-xs font-medium text-muted-foreground">{k}</div>
          <div className="mt-2 font-display text-xl font-semibold tracking-tight tabular-nums text-foreground">
            {v}
          </div>
        </div>
      ))}
    </div>
  );
}

type Cell = string | number | boolean | null;

export function Grid({
  headers,
  rows,
  action,
  onSelect,
  onFilteredIndicesChange,
  rowClassName,
}: {
  headers: string[];
  rows: Cell[][];
  action?: (index: number) => ReactNode;
  onSelect?: (ids: number[]) => void;
  onFilteredIndicesChange?: ((indices: number[]) => void) | undefined;
  rowClassName?: ((index: number) => string | undefined) | undefined;
}) {
  const [printAll, printing] = useState(false);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState(0);
  const [page, setPage] = useState(0);
  const [selected, select] = useState<number[]>([]);
  const key = "prisma-grid-" + headers.join("|");
  const [order, reorder] = useState<number[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(key) ?? "null") ?? headers.map((_, i) => i);
    } catch {
      return headers.map((_, i) => i);
    }
  });
  const cols = order.length === headers.length ? order : headers.map((_, i) => i);

  const numericColSet = useMemo(() => {
    const set = new Set<number>();
    for (const colIdx of cols) {
      if (rows.some((r) => typeof r[colIdx] === "number")) {
        set.add(colIdx);
      }
    }
    return set;
  }, [cols, rows]);

  const numericCols = useMemo(
    () => cols.filter((colIdx) => numericColSet.has(colIdx)),
    [cols, numericColSet],
  );

  const colKinds = useMemo(
    () =>
      headers.map((h) => {
        const norm = normalizeText(h);
        if (norm === "debito" || norm === "debitos") return "debit" as const;
        if (norm === "credito" || norm === "creditos") return "credit" as const;
        return "signed" as const;
      }),
    [headers],
  );

  const compiledQuery = useMemo(() => compileSearchQuery(search), [search]);
  const values = useMemo(() => {
    const indexed = rows.map((cells, i) => ({ i, cells }));
    const filtered = compiledQuery.raw
      ? indexed.filter((r) => {
          const textParts: string[] = [];
          const signedCents: number[] = [];
          const debitCents: number[] = [];
          const creditCents: number[] = [];

          for (const colIdx of cols) {
            const cell = r.cells[colIdx];
            if (typeof cell === "number") {
              const kind = colKinds[colIdx] ?? "signed";
              if (kind === "debit") debitCents.push(cell);
              else if (kind === "credit") creditCents.push(cell);
              else signedCents.push(cell);
            } else if (cell !== null && cell !== undefined && cell !== false) {
              textParts.push(String(cell));
            }
          }

          return matchesSearchQuery(compiledQuery, {
            text: textParts.join(" "),
            signedCents,
            debitCents,
            creditCents,
          });
        })
      : indexed;

    if (!sort) return filtered;
    const sortCol = Math.abs(sort) - 1;
    const dir = Math.sign(sort);
    return [...filtered].sort((a, b) => {
      const av = a.cells[sortCol];
      const bv = b.cells[sortCol];
      if (typeof av === "number" && typeof bv === "number") {
        return dir * (av - bv);
      }
      return dir * String(av ?? "").localeCompare(String(bv ?? ""), "pt-BR", { numeric: true });
    });
  }, [rows, cols, colKinds, compiledQuery, sort]);

  const filteredSignature = values.map((v) => v.i).join(",");
  const lastSignatureRef = useRef<string | null>(null);
  useEffect(() => {
    if (!onFilteredIndicesChange) return;
    if (lastSignatureRef.current === filteredSignature) return;
    lastSignatureRef.current = filteredSignature;
    onFilteredIndicesChange(values.map((v) => v.i));
  }, [filteredSignature, onFilteredIndicesChange, values]);

  const totalPages = Math.max(1, Math.ceil(values.length / 100));
  const current = Math.min(page, totalPages - 1);
  const toggle = (indices: number[]) => {
    select(indices);
    onSelect?.(indices);
  };

  const selectedRows = new Set(selected);
  const included = values.filter((r) => selectedRows.has(r.i));
  const data = included.length ? included : values;

  const matrix = () => [
    cols.map((i) => headers[i]),
    ...data.map((r) =>
      cols.map((i) => (typeof r.cells[i] === "number" ? Number(r.cells[i]) / 100 : r.cells[i])),
    ),
  ];

  const exportFile = async () => {
    const X = await import("xlsx");
    const wb = X.utils.book_new();
    X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet(matrix()), "Prisma");
    X.writeFile(wb, "Prisma-" + iso() + ".xlsx");
  };

  const handlePrint = () => {
    printing(true);
    setTimeout(() => {
      window.print();
      printing(false);
    }, 150);
  };

  const handleCopy = () => {
    void navigator.clipboard
      .writeText(
        matrix()
          .map((r) =>
            r.map((v) => (typeof v === "string" && /^[=+@-]/.test(v) ? "'" + v : v)).join("\t"),
          )
          .join("\n"),
      )
      .then(() => toast.success("Tabela copiada"));
  };

  const [stat, setStat] = useState<number>(-1);
  const activeStatCol = stat >= 0 && numericColSet.has(stat) ? stat : (numericCols[0] ?? -1);
  const selectedNumbers =
    included.length > 0 && activeStatCol >= 0
      ? included
          .map((r) => r.cells[activeStatCol])
          .filter((n): n is number => typeof n === "number")
      : [];
  const selectedTotal = sum(selectedNumbers, (n) => n);

  const sortCol = Math.abs(sort) - 1;
  const visibleRows = printAll ? values : values.slice(current * 100, current * 100 + 100);

  return (
    <div className="min-w-0 overflow-hidden rounded-2xl border border-border/80 bg-card shadow-[0_1px_2px_rgba(15,23,42,0.03)] print:rounded-none print:border-none print:shadow-none">
      {/* Unified Mercury Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/60 px-4 py-3 print:hidden">
        <div className="relative min-w-[210px] flex-1 sm:max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            aria-label="Buscar na tabela"
            placeholder="Buscar por texto ou valor (ex.: 4.000,00)..."
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(0);
              if (selected.length > 0) toggle([]);
            }}
            className="h-9 w-full rounded-lg border border-border/80 bg-background/60 pl-9 pr-8 text-xs text-foreground placeholder:text-muted-foreground/80 focus-visible:border-primary/60 focus-visible:bg-card focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/20"
          />
          {search && (
            <button
              type="button"
              aria-label="Limpar busca"
              onClick={() => {
                setSearch("");
                setPage(0);
                if (selected.length > 0) toggle([]);
              }}
              className="absolute right-2 top-1/2 -translate-y-1/2 !rounded-md !border-transparent !bg-transparent !p-1 text-muted-foreground !shadow-none hover:!bg-muted hover:!text-foreground"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>

        <div className="flex items-center gap-3">
          <span className="text-xs tabular-nums text-muted-foreground">
            {compiledQuery.raw
              ? `${values.length} de ${rows.length} registros`
              : `${values.length} ${values.length === 1 ? "registro" : "registros"}`}
          </span>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/80 bg-card px-3 text-xs font-medium text-foreground shadow-none transition-colors hover:bg-muted/60"
              >
                <Download className="size-3.5 text-muted-foreground" />
                <span>Exportar</span>
                <ChevronDown className="size-3 text-muted-foreground" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              {included.length > 0 && (
                <>
                  <DropdownMenuLabel className="text-[11px] font-normal text-muted-foreground">
                    Exportar {included.length} linha(s) marcada(s)
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />
                </>
              )}
              <DropdownMenuItem onClick={() => void exportFile()}>
                <FileSpreadsheet className="size-4 text-muted-foreground" />
                Exportar Excel (.xlsx)
              </DropdownMenuItem>
              <DropdownMenuItem onClick={handlePrint}>
                <Printer className="size-4 text-muted-foreground" />
                Imprimir / PDF
              </DropdownMenuItem>
              <DropdownMenuItem onClick={handleCopy}>
                <Copy className="size-4 text-muted-foreground" />
                Copiar tabela
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* Contextual Selection & Sum Bar — visible ONLY when rows are selected */}
      {included.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/60 bg-primary/[0.04] px-4 py-2 text-xs print:hidden">
          <div className="flex items-center gap-2.5">
            <span className="font-medium tabular-nums text-foreground">
              {included.length} {included.length === 1 ? "selecionado" : "selecionados"}
            </span>
            <button
              type="button"
              onClick={() => toggle([])}
              className="inline-flex items-center gap-1 !rounded-md !border-transparent !bg-transparent !px-2 !py-1 text-xs font-medium text-muted-foreground !shadow-none hover:!bg-muted/70 hover:!text-foreground"
            >
              <X className="size-3" />
              Limpar seleção
            </button>
          </div>

          {numericCols.length > 0 && (
            <div className="flex flex-wrap items-center gap-2.5">
              <label className="inline-flex items-center gap-1.5 text-muted-foreground">
                <span>Somar:</span>
                <select
                  aria-label="Somar coluna"
                  value={activeStatCol}
                  onChange={(e) => setStat(Number(e.target.value))}
                  className="h-7 rounded-md border border-border/80 bg-card px-2 py-0.5 text-xs text-foreground shadow-none"
                >
                  {numericCols.map((colIdx) => (
                    <option key={colIdx} value={colIdx}>
                      {headers[colIdx]}
                    </option>
                  ))}
                </select>
              </label>
              {selectedNumbers.length > 0 && (
                <span className="tabular-nums text-muted-foreground">
                  Soma{" "}
                  <strong className="font-semibold text-foreground">{money(selectedTotal)}</strong>
                  <span className="mx-1.5 opacity-50">·</span>
                  Média{" "}
                  <strong className="font-medium text-foreground">
                    {money(selectedTotal / selectedNumbers.length)}
                  </strong>
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Clean Mercury Table */}
      <div className="max-h-[60vh] overflow-auto print:max-h-none print:overflow-visible">
        <table className="w-full border-collapse text-left text-[13px] tabular-nums">
          <thead className="sticky top-0 z-10 bg-muted/35 backdrop-blur-xs">
            <tr>
              <th className="w-10 border-b border-border/60 py-2.5 pl-4 pr-2 print:hidden">
                <input
                  type="checkbox"
                  aria-label="Selecionar filtrados"
                  className="size-3.5 cursor-pointer rounded accent-primary"
                  checked={values.length > 0 && included.length === values.length}
                  onChange={(e) => toggle(e.target.checked ? values.map((v) => v.i) : [])}
                />
              </th>
              {cols.map((i) => {
                const isNum = numericColSet.has(i);
                const isSorted = sort !== 0 && sortCol === i;
                return (
                  <th
                    key={i}
                    draggable
                    onDragStart={(e) => e.dataTransfer.setData("text/plain", String(i))}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      const from = Number(e.dataTransfer.getData("text/plain"));
                      if (!cols.includes(from)) return;
                      const next = cols.filter((n) => n !== from);
                      next.splice(cols.indexOf(i), 0, from);
                      reorder(next);
                      localStorage.setItem(key, JSON.stringify(next));
                    }}
                    className={`whitespace-nowrap border-b border-border/60 px-4 py-2.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground select-none ${
                      isNum ? "text-right" : "text-left"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setSort(sort === i + 1 ? -sort : i + 1)}
                      className={`inline-flex items-center gap-1 !border-none !bg-transparent !p-0 text-[11px] font-medium uppercase tracking-wider text-muted-foreground !shadow-none transition-colors hover:!bg-transparent hover:!text-foreground ${
                        isNum ? "ml-auto flex-row-reverse" : ""
                      }`}
                    >
                      <span>{headers[i]}</span>
                      {isSorted &&
                        (sort > 0 ? (
                          <ArrowUp className="size-3 text-primary" />
                        ) : (
                          <ArrowDown className="size-3 text-primary" />
                        ))}
                    </button>
                  </th>
                );
              })}
              {action && (
                <th className="whitespace-nowrap border-b border-border/60 px-4 py-2.5 text-right text-[11px] font-medium uppercase tracking-wider text-muted-foreground print:hidden">
                  Ações
                </th>
              )}
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50">
            {visibleRows.map(({ i, cells }, j) => {
              const isRowSelected = selectedRows.has(i);
              const customRowClass = rowClassName?.(i);
              return (
                <tr
                  key={i}
                  data-synthetic-row={customRowClass ? "true" : undefined}
                  className={
                    isRowSelected
                      ? "bg-primary/[0.06] transition-colors"
                      : customRowClass
                        ? `${customRowClass} transition-colors`
                        : "transition-colors hover:bg-muted/35"
                  }
                >
                  <td className="w-10 py-3 pl-4 pr-2 align-middle print:hidden">
                    <input
                      aria-label={"Linha " + (j + 1)}
                      type="checkbox"
                      className="size-3.5 cursor-pointer rounded accent-primary"
                      checked={isRowSelected}
                      onChange={(e) =>
                        toggle(
                          e.target.checked ? [...selected, i] : selected.filter((v) => v !== i),
                        )
                      }
                    />
                  </td>
                  {cols.map((col) => {
                    const v = cells[col];
                    const isNum = typeof v === "number";
                    return (
                      <td
                        tabIndex={0}
                        key={col}
                        onKeyDown={(e) => {
                          const cell = e.currentTarget;
                          const row = cell.parentElement as HTMLTableRowElement;
                          const idx = cell.cellIndex;
                          const dest =
                            e.key === "ArrowRight"
                              ? row.cells[idx + 1]
                              : e.key === "ArrowLeft"
                                ? row.cells[idx - 1]
                                : e.key === "ArrowDown"
                                  ? (row.nextElementSibling as HTMLTableRowElement)?.cells[idx]
                                  : e.key === "ArrowUp"
                                    ? (row.previousElementSibling as HTMLTableRowElement)?.cells[
                                        idx
                                      ]
                                    : null;
                          if (dest) {
                            e.preventDefault();
                            dest.focus();
                          }
                        }}
                        className={`px-4 py-3 align-middle focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/40 ${
                          isNum
                            ? `whitespace-nowrap text-right font-medium ${v < 0 ? "text-negative" : "text-foreground"}`
                            : "text-foreground/90"
                        }`}
                      >
                        {isNum ? money(v) : String(v ?? "")}
                      </td>
                    );
                  })}
                  {action && (
                    <td className="whitespace-nowrap px-4 py-2.5 text-right align-middle print:hidden">
                      {action(i)}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
        {!values.length && (
          <div className="px-6 py-10 text-center text-sm text-muted-foreground">
            {compiledQuery.raw
              ? "Nenhum registro encontrado para esta busca."
              : "Nenhum registro para o período selecionado."}
          </div>
        )}
      </div>

      {/* Pagination Footer */}
      {values.length > 100 && (
        <div className="flex items-center justify-between gap-3 border-t border-border/60 px-4 py-2.5 text-xs text-muted-foreground print:hidden">
          <span className="tabular-nums">
            Página {current + 1} de {totalPages}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!current}
              onClick={() => setPage(current - 1)}
              className="h-7 rounded-md border border-border/80 bg-card px-2.5 text-xs font-medium text-foreground shadow-none hover:bg-muted/60 disabled:opacity-45"
            >
              Anterior
            </button>
            <button
              type="button"
              disabled={(current + 1) * 100 >= values.length}
              onClick={() => setPage(current + 1)}
              className="h-7 rounded-md border border-border/80 bg-card px-2.5 text-xs font-medium text-foreground shadow-none hover:bg-muted/60 disabled:opacity-45"
            >
              Próxima
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
