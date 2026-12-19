import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/configuracoes")({
  component: () => <Workbench page="configuracoes" title="Parâmetros e acesso" />,
});
