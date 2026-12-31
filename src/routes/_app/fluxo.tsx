import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/fluxo")({
  component: () => <Workbench page="fluxo" title="Fluxo de caixa projetado" />,
});
