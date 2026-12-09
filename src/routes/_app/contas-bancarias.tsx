import { createFileRoute } from "@tanstack/react-router";
import { BankAccountsPage } from "@/components/bank-accounts-page";

export const Route = createFileRoute("/_app/contas-bancarias")({
  component: BankAccountsPage,
});
