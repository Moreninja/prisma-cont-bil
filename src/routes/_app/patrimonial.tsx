import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/patrimonial")({
  component: () => <Workbench page="patrimonial" title="Conciliação Geral" />,
});
