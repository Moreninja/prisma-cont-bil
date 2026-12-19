import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/balancete")({
  component: () => <Workbench page="balancete" title="Balancete" />,
});
