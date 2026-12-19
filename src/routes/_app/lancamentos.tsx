import { createFileRoute } from "@tanstack/react-router";
import { JournalEntriesPage } from "@/components/journal-entries-page";

export const Route = createFileRoute("/_app/lancamentos")({
  validateSearch: (search: Record<string, unknown>): { entryId?: string | undefined } => ({
    entryId: typeof search["entryId"] === "string" ? search["entryId"] : undefined,
  }),
  component: LancamentosRoute,
});

function LancamentosRoute() {
  const { entryId } = Route.useSearch();
  return <JournalEntriesPage initialEntryId={entryId} />;
}
