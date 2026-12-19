import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/contatos")({
  component: () => <Workbench page="contatos" title="Clientes e fornecedores" />,
});
