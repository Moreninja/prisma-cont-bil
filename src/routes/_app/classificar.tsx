import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/classificar")({
  component: () => <Workbench page="classificar" title="Classificação em lote" />,
});
