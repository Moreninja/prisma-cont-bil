import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  getBankLedgerDisplayName,
  getBankSearchText,
  getBankSecondaryMeta,
  getBankSelectorLabel,
} from "@/lib/bank-display";
import {
  buildRuleApplicationPreview,
  buildUnifiedStatementRows,
} from "@/lib/reconciliation-classify";
import { Grid } from "@/components/workbench/grid";
import type { BankAccountRecord, BankTransactionRecord } from "@/integrations/firebase/db";
import type { ClassificationRuleRecord } from "@/integrations/firebase/accounting-db";

describe("UX Round 4 — Nome contábil, Aplicar regras na seleção e Grid Mercury", () => {
  it("prioriza o nome da conta contábil vinculada em todos os rótulos bancários e oculta números nos seletores", () => {
    const accountsById = new Map([
      ["acc-mp", { id: "acc-mp", code: "1.1.1.02", description: "Mercado Pago c/c" }],
      ["acc-inter", { id: "acc-inter", code: "1.1.1.03", description: "Inter c/c" }],
    ]);

    const bankMp = {
      id: "bank-mp",
      name: "0001-987654",
      institution_name: "Mercado Pago",
      account_number: "987654",
      ledger_account_id: "acc-mp",
    };

    const bankUnlinked = {
      id: "bank-raw",
      name: "Conta Reserva",
      institution_name: "Banco X",
      account_number: null,
      ledger_account_id: "acc-missing",
    };

    expect(getBankLedgerDisplayName(bankMp, accountsById)).toBe("Mercado Pago c/c");
    expect(getBankSelectorLabel(bankMp, accountsById)).toBe("Mercado Pago c/c");
    expect(getBankSelectorLabel(bankMp, accountsById)).not.toContain("987654");
    expect(getBankSecondaryMeta(bankMp, accountsById)).toBe("Nº 987654");
    expect(getBankSearchText(bankMp, accountsById)).toContain("Mercado Pago c/c");
    expect(getBankSearchText(bankMp, accountsById)).toContain("987654");

    expect(getBankLedgerDisplayName(bankUnlinked, accountsById)).toBe("Conta Reserva");
  });

  it("avalia Aplicar regras somente nos itens marcados do extrato e informa quantos ficaram sem regra", () => {
    const now = "2026-03-10T00:00:00.000Z";
    const bankMp: BankAccountRecord = {
      id: "bank-mp",
      entity_id: "ent-1",
      institution_name: "Mercado Pago",
      name: "998877",
      bank_code: "323",
      branch: "0001",
      account_number: "998877",
      account_type: "checking",
      currency: "BRL",
      ledger_account_id: "acc-mp",
      opening_balance: 0,
      opening_balance_date: "2026-01-01",
      is_active: true,
      color: null,
      icon: null,
      created_at: now,
      updated_at: now,
    };

    const accountsById = new Map([
      [
        "acc-mp",
        {
          id: "acc-mp",
          code: "1.1.1.02",
          description: "Mercado Pago c/c",
          nature: 1,
          account_type: "analytic" as const,
          is_active: true,
        },
      ],
      [
        "acc-tarifa",
        {
          id: "acc-tarifa",
          code: "4.1.1.01",
          description: "Tarifas bancárias",
          nature: 5,
          account_type: "analytic" as const,
          is_active: true,
        },
      ],
    ]);

    const categoriesById = new Map([
      [
        "cat-tarifa",
        {
          id: "cat-tarifa",
          name: "Tarifas bancárias",
          ledger_account_id: "acc-tarifa",
          is_active: true,
        },
      ],
    ]);

    const makeBankTxn = (id: string, desc: string, amount: number): BankTransactionRecord => ({
      id,
      entity_id: "ent-1",
      bank_account_id: bankMp.id,
      batch_id: "b1",
      txn_date: "2026-03-10",
      sequence: 1,
      original_description: desc,
      original_history: null,
      complement: null,
      external_id: null,
      amount,
      direction: amount >= 0 ? "in" : "out",
      currency: "BRL",
      bank_balance: null,
      source_ref: null,
      dedupe_hash: `h-${id}`,
      processing_status: "imported",
      notes: null,
      created_at: now,
      updated_at: now,
    });

    const { rows } = buildUnifiedStatementRows({
      bankId: bankMp.id,
      bankTransactions: [
        makeBankTxn("bt-1", "TARIFA PIX", -15),
        makeBankTxn("bt-2", "PADARIA CENTRAL", -42),
        makeBankTxn("bt-3", "TARIFA TED", -10), // unchecked!
      ],
      financial: [],
      splits: [],
      controls: [],
      categoriesById,
      accountsById,
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
      closedUntil: "",
    });

    const rules: ClassificationRuleRecord[] = [
      {
        id: "r1",
        entity_id: "ent-1",
        name: "Tarifas",
        priority: 10,
        is_active: true,
        match_type: "contains",
        pattern: "TARIFA",
        institution_name: null,
        bank_account_id: null,
        direction: "out",
        min_amount: null,
        max_amount: null,
        set_category_id: "cat-tarifa",
        set_reference: null,
        set_contact_id: null,
        created_at: now,
        updated_at: now,
      },
    ];

    const preview = buildRuleApplicationPreview({
      rows,
      rules,
      bankAccount: bankMp,
      categoriesById,
      accountsById,
      targetBankTxnIds: ["bt-1", "bt-2"],
    });

    expect(preview.evaluatedCount).toBe(2);
    expect(preview.eligibleCount).toBe(1);
    expect(preview.unmatchedCount).toBe(1);
    expect(preview.items.map((it) => it.row.bankTxn.id)).toEqual(["bt-1"]);
  });

  it("Grid Mercury usa busca única, menu único Exportar e mostra Somar coluna apenas com linhas selecionadas", () => {
    const onSelect = vi.fn();
    render(
      <Grid
        headers={["Data", "Descrição", "Valor"]}
        rows={[
          ["10/03/2026", "Mercado Pago c/c", 15000],
          ["11/03/2026", "Inter c/c", 25000],
        ]}
        onSelect={onSelect}
      />,
    );

    // No per-column filter inputs
    expect(screen.queryByLabelText("Filtrar Descrição")).toBeNull();
    expect(screen.queryByLabelText("Filtrar Data")).toBeNull();

    // Unified search and single Exportar menu
    const search = screen.getByLabelText("Buscar na tabela");
    expect(screen.getByRole("button", { name: /Exportar/i })).toBeTruthy();

    // "Somar coluna" hidden when nothing is selected
    expect(screen.queryByLabelText("Somar coluna")).toBeNull();

    // Selecting a row reveals contextual selection bar with Somar coluna + live sum
    fireEvent.click(screen.getByLabelText("Linha 1"));
    expect(onSelect).toHaveBeenLastCalledWith([0]);
    expect(screen.getByLabelText("Somar coluna")).toBeTruthy();
    expect(document.body.textContent).toContain("Soma 150,00");

    // Selecting second row updates sum to 400,00
    fireEvent.click(screen.getByLabelText("Linha 2"));
    expect(document.body.textContent).toContain("Soma 400,00");

    // Unified search filters rows and clears selection
    fireEvent.change(search, { target: { value: "Inter" } });
    expect(screen.getByText("Inter c/c")).toBeTruthy();
    expect(screen.queryByText("Mercado Pago c/c")).toBeNull();
    expect(screen.queryByLabelText("Somar coluna")).toBeNull();
  });
});
