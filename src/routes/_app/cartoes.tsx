import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/cartoes")({
  component: () => <Workbench page="cartoes" title="Cartões de crédito" />,
});
