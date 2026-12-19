import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/centros")({
  component: () => <Workbench page="centros" title="Centros de custo" />,
});
