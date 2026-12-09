import { createFileRoute } from "@tanstack/react-router";
import { PendingPhasePage } from "@/components/pending-phase-page";

export const Route = createFileRoute("/_app/importacoes")({
  component: () => <PendingPhasePage to="/importacoes" />,
});
