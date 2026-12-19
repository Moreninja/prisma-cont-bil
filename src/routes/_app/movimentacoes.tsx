import { createFileRoute } from "@tanstack/react-router";
import { FinancialTransactionsPage } from "@/components/financial-transactions-page";

export const Route = createFileRoute("/_app/movimentacoes")({
  component: FinancialTransactionsPage,
});
