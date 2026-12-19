import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/pagar")({
  component: () => <Workbench page="pagar" title="Contas a pagar" />,
});
