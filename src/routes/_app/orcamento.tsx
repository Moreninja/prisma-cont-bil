import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/orcamento")({
  component: () => <Workbench page="orcamento" title="Orçamento" />,
});
