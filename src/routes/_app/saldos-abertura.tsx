import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/saldos-abertura")({
  component: () => <Workbench page="saldos-abertura" title="Saldos de abertura" />,
});
