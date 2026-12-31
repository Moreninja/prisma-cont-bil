import { useEffect, useState } from "react";
import { toast } from "sonner";
import { readStatementFile } from "@/lib/read-statement-file";
import type { PdfPositionedLine } from "@/lib/pdf-table";
import {
  builtins,
  detectLayout,
  fields,
  newLayout,
  parseInvoice,
  pastedLines,
  type Header,
  type Layout,
  type Statement,
} from "@/lib/card-layout";
import { record, type Books } from "./model";

function LayoutEditor({
  layout: l,
  change,
  save,
  lines,
  busy,
}: {
  layout: Layout;
  change: (l: Layout) => void;
  save: () => void;
  lines: PdfPositionedLine[];
  busy: boolean;
}) {
  const patch = (v: Partial<Layout>) => change({ ...l, ...v });
  const [page, setPage] = useState(1);
  const pages = Array.from(new Set(lines.map((r) => r.page)));
  const labels = {
    name: "Nome do layout / banco",
    marker: "Texto exclusivo para reconhecer o banco",
    start: "Início da tabela (após o texto)",
    end: "Fim da tabela (antes do texto)",
    credit: "Créditos por descrição",
    exclude: "Ignorar linhas contendo",
  };
  const ranges = {
    from: "Página inicial",
    to: "Última página (0 = todas)",
    left: "Início da linha (%)",
    right: "Fim da linha (%)",
    valueAt: "Coluna do valor a partir de (%)",
    valueIndex: "Valor na linha (−1 = último)",
  };
  return (
    <div className="space-y-4 rounded-xl border bg-muted/20 p-4">
      <h2>Novo layout de fatura</h2>
      <p>
        Use textos que se repetem a cada mês, sem dados pessoais. Separe termos de crédito e
        exclusão com |. Ajuste a área da tabela para que as linhas comecem pela data.
      </p>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {(Object.keys(labels) as (keyof typeof labels)[]).map((k) => (
          <label key={k}>
            {labels[k]}
            <input
              className="w-full"
              value={l[k]}
              onChange={(e) => patch({ [k]: e.target.value })}
            />
          </label>
        ))}
        {(Object.keys(ranges) as (keyof typeof ranges)[]).map((k) => (
          <label key={k}>
            {ranges[k]}
            <input
              className="w-full"
              type="number"
              value={l[k]}
              onChange={(e) => patch({ [k]: Number(e.target.value) })}
            />
          </label>
        ))}
      </div>
      <label>
        <input
          type="checkbox"
          checked={l.flip}
          onChange={(e) => patch({ flip: e.target.checked })}
        />{" "}
        Despesas impressas com sinal negativo
      </label>
      <p>
        Para cada campo, indique o texto de referência, quantas linhas avançar (0 = mesma linha) e a
        posição da data ou valor na linha (1 = primeiro, −1 = último).
      </p>
      <div className="overflow-auto">
        <table>
          <thead>
            <tr>
              <th>Campo</th>
              <th>Texto de referência</th>
              <th>Avançar</th>
              <th>Posição</th>
            </tr>
          </thead>
          <tbody>
            {(Object.keys(fields) as Header[]).map((k) => (
              <tr key={k}>
                <td>{fields[k]}</td>
                {(["label", "offset", "index"] as const).map((f) => (
                  <td key={f}>
                    <input
                      aria-label={fields[k] + " " + f}
                      className={f === "label" ? "w-full" : "w-20"}
                      type={f === "label" ? "text" : "number"}
                      value={l.headers[k][f]}
                      onChange={(e) =>
                        patch({
                          headers: {
                            ...l.headers,
                            [k]: {
                              ...l.headers[k],
                              [f]: f === "label" ? e.target.value : Number(e.target.value),
                            },
                          },
                        })
                      }
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {lines.length > 0 && (
        <>
          <label>
            Inspecionar página{" "}
            <select value={page} onChange={(e) => setPage(+e.target.value)}>
              {pages.map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </label>
          <div className="max-h-64 overflow-auto rounded-lg border bg-background p-3 font-mono text-xs">
            {lines
              .filter((l) => l.page === page)
              .map((r, i) => (
                <div className="border-b py-1" key={i}>
                  {i + 1} ·{" "}
                  {r.tokens.length
                    ? r.tokens.map((t, j) => (
                        <span
                          key={j}
                          title={"Posição " + Math.round(t.xCenter * 100) + "%"}
                          className={
                            t.xCenter * 100 < l.left || t.xCenter * 100 > l.right
                              ? "opacity-30"
                              : t.xCenter * 100 >= l.valueAt && l.valueAt
                                ? "text-primary"
                                : ""
                          }
                        >
                          {t.text}{" "}
                        </span>
                      ))
                    : r.rawText}
                </div>
              ))}
          </div>
        </>
      )}
      <div className="tools">
        <button type="button" disabled={busy} onClick={save}>
          Salvar como novo layout
        </button>
        <span>A prévia é atualizada ao editar. Salvar o layout não importa a fatura.</span>
      </div>
    </div>
  );
}

export function CardReader({
  x,
  onRead,
  dirty,
}: {
  x: Books;
  onRead: (s: Statement, hash: string) => void;
  dirty: boolean;
}) {
  const [lines, setLines] = useState<PdfPositionedLine[]>([]);
  const [layout, setLayout] = useState<Layout>(newLayout());
  const [edit, setEdit] = useState(false),
    [hash, setHash] = useState(""),
    [busy, setBusy] = useState(false);
  const [paste, setPaste] = useState(""),
    [error, setError] = useState("");
  const [url, setUrl] = useState("");
  useEffect(
    () => () => {
      if (url) URL.revokeObjectURL(url);
    },
    [url],
  );
  const custom = x.items
    .filter((c) => c.kind === "card_layout")
    .sort((a, b) => (b.updated ?? "").localeCompare(a.updated ?? ""))
    .map((c) => JSON.parse(c.data["layout"]!) as Layout);
  function apply(l: Layout, source = lines, fileHash = hash) {
    setLayout(l);
    if (source.length) onRead(parseInvoice(source, l), fileHash);
  }
  function open(source: PdfPositionedLine[], fileHash: string) {
    setError("");
    setHash(fileHash);
    setLines(source);
    const l = detectLayout(source, custom);
    setEdit(!l.id);
    apply(l, source, fileHash);
  }
  async function read(file: File) {
    setBusy(true);
    setError("");
    setUrl(URL.createObjectURL(new Blob([file], { type: "application/pdf" })));
    setLines([]);
    setHash("");
    onRead(parseInvoice([], newLayout()), "");
    try {
      const f = await readStatementFile(file);
      if (!f.pdfPositionedLines?.length)
        throw Error("PDF sem texto. Cole as linhas extraídas ou transcreva os itens na prévia.");
      open(f.pdfPositionedLines, f.fileSha256);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Falha ao ler PDF.");
      setEdit(true);
      setLayout(newLayout());
    } finally {
      setBusy(false);
    }
  }
  const save = () => {
    if (
      !layout.name.trim() ||
      !layout.marker.trim() ||
      layout.from < 1 ||
      (layout.to > 0 && layout.to < layout.from) ||
      layout.left < 0 ||
      layout.right > 100 ||
      layout.left >= layout.right ||
      !layout.valueIndex ||
      layout.valueAt < 0 ||
      layout.valueAt >= layout.right ||
      Object.values(layout.headers).some(
        (h) => !h.index || !Number.isInteger(h.index) || !Number.isInteger(h.offset),
      )
    ) {
      toast.error("Verifique nome, identificador, páginas, posições e colunas.");
      return;
    }
    const id = "cl_" + crypto.randomUUID();
    const copy = { ...layout, id };
    void x
      .run(
        () =>
          x.save(
            [record("card_layout", copy.name, undefined, 0, { layout: JSON.stringify(copy) }, id)],
            "Layout de fatura",
          ),
        "Layout cadastrado",
      )
      .then((status) => {
        if (status === "done") {
          setLayout(copy);
          setEdit(false);
        }
      });
  };
  return (
    <section className="min-w-0">
      <h2>Importar fatura de cartão</h2>
      <p>
        O PDF é lido neste navegador. Se a leitura divergir, ajuste o layout ou corrija a prévia
        antes de confirmar.
      </p>
      <div className="tools">
        <input
          type="file"
          aria-label="Fatura em PDF"
          accept=".pdf,application/pdf"
          disabled={busy || x.busy}
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void read(f);
          }}
        />
        <select
          aria-label="Layout de fatura"
          disabled={busy || x.busy}
          value={layout.id}
          onChange={(e) => {
            const l = [...custom, ...builtins].find((l) => l.id === e.target.value);
            setEdit(!l);
            apply(l ?? newLayout());
          }}
        >
          <option value="">Personalizado</option>
          <optgroup label="Padrão">
            {builtins.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </optgroup>
          <optgroup label="Meus layouts">
            {custom.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </optgroup>
        </select>
        <button
          disabled={x.busy}
          onClick={() => {
            setLayout({ ...layout, id: "", name: layout.name ? layout.name + " · ajuste" : "" });
            setEdit(true);
          }}
        >
          Criar layout a partir deste
        </button>
        {url && (
          <a href={url} target="_blank" rel="noreferrer" className="text-primary underline">
            Conferir PDF original
          </a>
        )}
      </div>
      {busy && <p role="status">Lendo documento…</p>}
      {error && <p role="alert">{error}</p>}
      {dirty && <p>Trocar o arquivo ou editar o layout substitui os ajustes manuais da prévia.</p>}
      {edit && (
        <LayoutEditor layout={layout} change={apply} save={save} lines={lines} busy={x.busy} />
      )}
      <details>
        <summary>Colar texto ou cadastrar manualmente</summary>
        <p>
          Use uma linha por compra. Exemplo de formato aceito — 15/01/2026 Mercado Parcela 1/3 R$
          100,00
        </p>
        <textarea
          aria-label="Texto da fatura"
          value={paste}
          onChange={(e) => setPaste(e.target.value)}
          rows={5}
          className="w-full"
        />
        <div className="tools">
          <button
            disabled={!paste.trim() || x.busy}
            onClick={() => {
              setUrl("");
              open(pastedLines(paste), "");
            }}
          >
            Ler texto
          </button>
          <button
            disabled={x.busy}
            onClick={() => {
              setUrl("");
              setLines([]);
              setEdit(false);
              setHash("");
              onRead(
                { ...parseInvoice([], newLayout()), bank: layout.name, total: 0, minimum: 0 },
                "",
              );
            }}
          >
            Nova fatura manual
          </button>
        </div>
      </details>
    </section>
  );
}
