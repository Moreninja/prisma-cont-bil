import { fireEvent, render, screen, waitFor, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CardReader } from "@/components/workbench/card-reader";
import type { Books } from "@/components/workbench/model";
import type { Control } from "@/integrations/firebase/controls";

afterEach(cleanup);
it("abre o editor em banco desconhecido, atualiza a prévia sem gravar e reutiliza o modelo salvo", async () => {
  const onRead = vi.fn();
  const save = vi.fn(async (_rows: Control[]) => {});
  const x = {
    items: [],
    busy: false,
    save,
    run: async (fn: () => Promise<void>) => {
      await fn();
      return "done";
    },
  } as unknown as Books;
  const { rerender } = render(<CardReader x={x} onRead={onRead} dirty={false} />);
  const read = () => {
    fireEvent.click(screen.getByText("Colar texto ou cadastrar manualmente"));
    fireEvent.change(screen.getByLabelText("Texto da fatura"), {
      target: {
        value:
          "Banco Azul\nVencimento 05/02/2026\nFechamento 25/01/2026\nTotal da fatura 9,00\nPagamento mínimo 1,00\n10/01 Loja 10,00\n12/01 Bônus 1,00",
      },
    });
    fireEvent.click(screen.getByText("Ler texto"));
  };
  read();
  expect(screen.getByText("Novo layout de fatura")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Nome do layout / banco"), { target: { value: "Azul" } });
  fireEvent.change(screen.getByLabelText("Texto exclusivo para reconhecer o banco"), {
    target: { value: "Banco Azul" },
  });
  fireEvent.change(screen.getByLabelText("Créditos por descrição"), { target: { value: "Bônus" } });
  expect(onRead.mock.calls.at(-1)?.[0]).toMatchObject({
    bank: "Azul",
    total: 900,
    items: [{ amount: 1000 }, { amount: -100, type: "adjust" }],
  });
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Salvar como novo layout"));
  await waitFor(() => expect(screen.queryByText("Novo layout de fatura")).toBeNull());
  const rows = save.mock.calls[0]![0];
  expect(rows).toMatchObject([{ kind: "card_layout", name: "Azul" }]);
  expect(JSON.stringify(rows)).not.toContain("Loja");
  rerender(<CardReader key="new" x={{ ...x, items: rows }} onRead={onRead} dirty={false} />);
  read();
  expect(screen.queryByText("Novo layout de fatura")).toBeNull();
  expect(onRead.mock.calls.at(-1)?.[0].bank).toBe("Azul");
  fireEvent.click(screen.getByText("Criar layout a partir deste"));
  expect(screen.getByText("Novo layout de fatura")).toBeTruthy();
  expect(save).toHaveBeenCalledTimes(1);
});
