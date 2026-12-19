import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/diario")({
  component: () => <Workbench page="diario" title="Livro Diário" />,
});
