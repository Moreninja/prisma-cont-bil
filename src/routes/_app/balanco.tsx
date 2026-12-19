import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/balanco")({
  component: () => <Workbench page="balanco" title="Balanço patrimonial" />,
});
