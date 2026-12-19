import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/resultado")({
  component: () => <Workbench page="resultado" title="Conferência de resultado" />,
});
