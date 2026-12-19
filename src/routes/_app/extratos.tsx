import { createFileRoute } from "@tanstack/react-router";
import { BankStatementsPage } from "@/components/bank-statements-page";

interface ExtratosSearch {
  batchId?: string | undefined;
  bankAccountId?: string | undefined;
}

export const Route = createFileRoute("/_app/extratos")({
  validateSearch: (search: Record<string, unknown>): ExtratosSearch => ({
    batchId: typeof search["batchId"] === "string" ? search["batchId"] : undefined,
    bankAccountId:
      typeof search["bankAccountId"] === "string" ? search["bankAccountId"] : undefined,
  }),
  component: ExtratosRouteComponent,
});

function ExtratosRouteComponent() {
  const { batchId, bankAccountId } = Route.useSearch();
  return (
    <BankStatementsPage
      key={`${batchId ?? ""}:${bankAccountId ?? ""}`}
      {...(batchId ? { initialBatchId: batchId } : {})}
      {...(bankAccountId ? { initialBankAccountId: bankAccountId } : {})}
    />
  );
}
