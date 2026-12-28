import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/periodos")({
  component: () => <Workbench page="periodos" title="Encerramento de Períodos" />,
});
