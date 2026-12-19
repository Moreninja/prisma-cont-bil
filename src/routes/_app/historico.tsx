import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/historico")({
  component: () => <Workbench page="historico" title="Histórico" />,
});
