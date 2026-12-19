import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/receber")({
  component: () => <Workbench page="receber" title="Contas a receber" />,
});
