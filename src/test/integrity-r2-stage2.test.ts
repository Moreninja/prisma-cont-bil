import { describe, expect, it } from "vitest";
import {
  findInconsistentNatureAccounts,
  findStructuralChartAnomalies,
  validateNewAccount,
} from "@/lib/accounts";
import { analyzeChartImport } from "@/lib/chart-import";

describe("Rodada 2 — Etapa 2: diagnóstico de natureza e alerta estrutural no Plano de Contas", () => {
  const cpcChart = [
    { id: "1", code: "1", description: "Ativo", nature: 1, parent_id: null },
    { id: "1.01", code: "1.01", description: "Ativo Circulante", nature: 1, parent_id: "1" },
    { id: "1.01.01", code: "1.01.01", description: "Caixa", nature: 1, parent_id: "1.01" },
    { id: "2", code: "2", description: "Passivo e Patrimônio Líquido", nature: 2, parent_id: null },
    { id: "2.01", code: "2.01", description: "Passivo Circulante", nature: 2, parent_id: "2" },
    { id: "2.01.01", code: "2.01.01", description: "Fornecedores", nature: 2, parent_id: "2.01" },
    { id: "2.03", code: "2.03", description: "Patrimônio Líquido", nature: 3, parent_id: "2" },
    { id: "2.03.01", code: "2.03.01", description: "Capital Social", nature: 3, parent_id: "2.03" },
    {
      id: "2.03.02",
      code: "2.03.02",
      description: "Reservas de Lucros",
      nature: 3,
      parent_id: "2.03",
    },
    { id: "3", code: "3", description: "Resultado", nature: 4, parent_id: null },
    { id: "3.01", code: "3.01", description: "Receita Bruta", nature: 4, parent_id: "3" },
    {
      id: "3.01.01",
      code: "3.01.01",
      description: "Venda de Serviços",
      nature: 4,
      parent_id: "3.01",
    },
    {
      id: "3.01.02",
      code: "3.01.02",
      description: "Deduções da Receita",
      nature: 4,
      parent_id: "3.01",
    },
    { id: "3.02", code: "3.02", description: "Despesas Operacionais", nature: 4, parent_id: "3" },
    { id: "3.02.01", code: "3.02.01", description: "Aluguel", nature: 4, parent_id: "3.02" },
  ];

  it("não acusa falsos positivos em plano CPC brasileiro (PL=3 sob grupo 2 e Receitas/Despesas=4 sob grupo 3)", () => {
    const issues = findInconsistentNatureAccounts(cpcChart);
    expect(issues).toHaveLength(0);

    const structural = findStructuralChartAnomalies(cpcChart);
    expect(structural).toHaveLength(0);
  });

  it("continua aceitando plano clássico de 5 grupos (3=PL, 4=Resultado, 5=Auxiliar)", () => {
    const fiveGroupChart = [
      { id: "1", code: "1", description: "Ativo", nature: 1, parent_id: null },
      { id: "2", code: "2", description: "Passivo", nature: 2, parent_id: null },
      { id: "3", code: "3", description: "Patrimônio Líquido", nature: 3, parent_id: null },
      { id: "3.01", code: "3.01", description: "Capital Social", nature: 3, parent_id: "3" },
      { id: "4", code: "4", description: "Resultado", nature: 4, parent_id: null },
      { id: "4.01", code: "4.01", description: "Receitas", nature: 4, parent_id: "4" },
      { id: "5", code: "5", description: "Contas de Compensação", nature: 5, parent_id: null },
    ];
    expect(findInconsistentNatureAccounts(fiveGroupChart)).toHaveLength(0);
  });

  it("lista exclusivamente contas com natureza realmente invertida (código, atual e esperada)", () => {
    const withErrors = [
      ...cpcChart,
      {
        id: "bad_res",
        code: "3.02.99",
        description: "Despesa cadastrada como Ativo",
        nature: 1,
        parent_id: "3.02",
      },
      {
        id: "bad_pl",
        code: "2.01.99",
        description: "PL indevido dentro de Passivo Circulante",
        nature: 3,
        parent_id: "2.01",
      },
    ];

    const issues = findInconsistentNatureAccounts(withErrors);
    expect(issues).toHaveLength(2);
    expect(issues[0]).toMatchObject({
      account: { code: "3.02.99" },
      currentNature: 1,
      expectedNature: 4,
    });
    expect(issues[1]).toMatchObject({
      account: { code: "2.01.99" },
      currentNature: 3,
      expectedNature: 2,
    });
  });

  it("detecta anomalia estrutural separada (ex.: Despesas Operacionais sob 3.01 Receita Bruta) sem marcar erro de natureza", () => {
    const misplacedExpense = [
      ...cpcChart,
      {
        id: "3.01.09",
        code: "3.01.09",
        description: "Despesas Operacionais",
        nature: 4,
        parent_id: "3.01",
      },
    ];

    // Natureza é 4 (Resultado), então não é erro de natureza
    expect(findInconsistentNatureAccounts(misplacedExpense)).toHaveLength(0);

    // Reportado no alerta estrutural separado
    const structural = findStructuralChartAnomalies(misplacedExpense);
    expect(structural).toHaveLength(1);
    expect(structural[0]?.account.code).toBe("3.01.09");
    expect(structural[0]?.parent.code).toBe("3.01");
    expect(structural[0]?.reason).toMatch(/despesa ou custo/i);
  });

  it("permite cadastrar/importar 2.03 PL (natureza 3) sob 2 Passivo e 3 Resultado (natureza 4)", () => {
    expect(
      validateNewAccount(
        {
          code: "2.03",
          description: "Patrimônio Líquido",
          accountType: "synthetic",
          nature: 3,
          currency: null,
        },
        { code: "2", accountType: "synthetic", nature: 2 },
        new Set(["2"]),
      ),
    ).toHaveLength(0);

    expect(
      validateNewAccount(
        {
          code: "3",
          description: "Resultado",
          accountType: "synthetic",
          nature: 4,
          currency: null,
        },
        null,
        new Set(),
      ),
    ).toHaveLength(0);

    const importIssues = analyzeChartImport(
      [
        {
          line: 2,
          code: "2",
          description: "Passivo",
          type: "S",
          currency: "",
          parentCode: "",
          level: "1",
          nature: "2",
        },
        {
          line: 3,
          code: "2.03",
          description: "Patrimônio Líquido",
          type: "S",
          currency: "",
          parentCode: "2",
          level: "2",
          nature: "3",
        },
        {
          line: 4,
          code: "3",
          description: "Resultado",
          type: "S",
          currency: "",
          parentCode: "",
          level: "1",
          nature: "4",
        },
      ],
      new Set(),
    );
    expect(importIssues.filter((i) => i.kind === "nature_mismatch")).toHaveLength(0);
  });
});
