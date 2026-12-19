import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/pendencias")({
  component: () => <Workbench page="pendencias" title="Pendências" />,
});
