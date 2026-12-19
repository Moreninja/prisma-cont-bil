import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/evolucao")({
  component: () => <Workbench page="evolucao" title="Evolução patrimonial" />,
});
