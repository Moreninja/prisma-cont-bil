import { useState, type ReactNode } from "react";
import { money, type Props } from "./model";
import { iso, sum } from "@/lib/books";
import { toast } from "sonner";
export function Accounts({ x }: Props) {
  return x.analytic.map((a) => (
    <option key={a.id} value={a.id}>
      {a.code} · {a.description}
    </option>
  ));
}
export function Metrics({ values }: { values: Record<string, ReactNode> }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {Object.entries(values).map(([k, v]) => (
        <div className="rounded-xl border bg-card p-4 shadow-sm" key={k}>
          <div className="text-xs text-muted-foreground">{k}</div>
          <div className="mt-2 text-xl font-semibold tabular-nums">{v}</div>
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
}: {
  headers: string[];
  rows: Cell[][];
  action?: (index: number) => ReactNode;
  onSelect?: (ids: number[]) => void;
}) {
  const [printAll, printing] = useState(false);
  const [filters, setFilters] = useState<Record<number, string>>({});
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
  const values = rows
    .map((cells, i) => ({ i, cells }))
    .filter((r) =>
      Object.entries(filters).every(([col, v]) =>
        String(r.cells[Number(col)] ?? "")
          .toLowerCase()
          .includes(v.toLowerCase()),
      ),
    );
  const k = Math.abs(sort) - 1;
  if (sort)
    values.sort(
      (a, b) =>
        Math.sign(sort) *
        String(a.cells[k]).localeCompare(String(b.cells[k]), "pt-BR", { numeric: true }),
    );
  const current = Math.min(page, Math.max(0, Math.ceil(values.length / 100) - 1));
  const toggle = (indices: number[]) => {
    select(indices);
    onSelect?.(indices);
  };
  const selectedRows = new Set(selected);
  const included = values.filter((r) => selectedRows.has(r.i));
  const data = selected.length ? included : values;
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
  const [stat, setStat] = useState(-1);
  const numbers = data.map((r) => r.cells[stat]).filter((n): n is number => typeof n === "number");
  const total = sum(numbers, (n) => n);
  return (
    <div className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center gap-2 print:hidden">
        <span>
          {values.length} registros · {included.length} selecionados
        </span>
        <button type="button" onClick={() => void exportFile()}>
          Excel
        </button>
        <button
          type="button"
          onClick={() => {
            printing(true);
            setTimeout(() => {
              window.print();
              printing(false);
            }, 150);
          }}
        >
          Imprimir / PDF
        </button>
        <button
          type="button"
          onClick={() =>
            void navigator.clipboard
              .writeText(
                matrix()
                  .map((r) =>
                    r
                      .map((v) => (typeof v === "string" && /^[=+@-]/.test(v) ? "'" + v : v))
                      .join("\t"),
                  )
                  .join("\n"),
              )
              .then(() => toast.success("Copiado"))
          }
        >
          Copiar
        </button>
        <select aria-label="Somar coluna" value={stat} onChange={(e) => setStat(+e.target.value)}>
          <option value={-1}>Somar coluna</option>
          {cols
            .filter((i) => rows.some((r) => typeof r[i] === "number"))
            .map((i) => (
              <option key={i} value={i}>
                {headers[i]}
              </option>
            ))}
        </select>
        {!!numbers.length && (
          <span>
            Soma {money(total)} · Média {money(total / numbers.length)} · {numbers.length} valores
          </span>
        )}
      </div>
      <div className="max-h-[60vh] overflow-auto rounded-lg border print:max-h-none print:overflow-visible">
        <table className="w-full text-left text-xs tabular-nums">
          <thead className="sticky top-0 z-10 bg-muted">
            <tr>
              <th className="print:hidden">
                <input
                  type="checkbox"
                  aria-label="Selecionar filtrados"
                  checked={values.length > 0 && included.length === values.length}
                  onChange={(e) => toggle(e.target.checked ? values.map((v) => v.i) : [])}
                />
              </th>
              {cols.map((i) => (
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
                >
                  <div className="resize-x overflow-hidden min-w-20">
                    <button type="button" onClick={() => setSort(sort === i + 1 ? -sort : i + 1)}>
                      {headers[i]} {k === i ? (sort > 0 ? "↑" : "↓") : ""}
                    </button>
                    <input
                      className="block w-full print:hidden"
                      placeholder="Filtrar"
                      aria-label={"Filtrar " + headers[i]}
                      value={filters[i] ?? ""}
                      onChange={(e) => {
                        setFilters({ ...filters, [i]: e.target.value });
                        setPage(0);
                        toggle([]);
                      }}
                    />
                  </div>
                </th>
              ))}
              {action && <th className="print:hidden">Ações</th>}
            </tr>
          </thead>
          <tbody>
            {(printAll ? values : values.slice(current * 100, current * 100 + 100)).map(
              ({ i, cells }, j) => (
                <tr
                  key={i}
                  className={selected.includes(i) ? "bg-primary/10" : "hover:bg-muted/50"}
                >
                  <td className="print:hidden">
                    <input
                      aria-label={"Linha " + (j + 1)}
                      type="checkbox"
                      checked={selected.includes(i)}
                      onChange={(e) =>
                        toggle(
                          e.target.checked ? [...selected, i] : selected.filter((v) => v !== i),
                        )
                      }
                    />
                  </td>
                  {cols.map((col) => {
                    const v = cells[col];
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
                        className={
                          typeof v === "number"
                            ? "text-right whitespace-nowrap " + (v < 0 ? "text-rose-600" : "")
                            : ""
                        }
                      >
                        {typeof v === "number" ? money(v) : String(v ?? "")}
                      </td>
                    );
                  })}
                  {action && <td className="print:hidden">{action(i)}</td>}
                </tr>
              ),
            )}
          </tbody>
        </table>
        {!values.length && (
          <p className="p-6 text-muted-foreground">Nenhum registro para os filtros selecionados.</p>
        )}
      </div>
      {values.length > 100 && (
        <div className="flex gap-3 print:hidden">
          <button disabled={!current} onClick={() => setPage(current - 1)}>
            Anterior
          </button>
          {current + 1} / {Math.ceil(values.length / 100)}
          <button
            disabled={(current + 1) * 100 >= values.length}
            onClick={() => setPage(current + 1)}
          >
            Próxima
          </button>
        </div>
      )}
    </div>
  );
}
