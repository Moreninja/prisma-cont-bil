import { createFileRoute } from "@tanstack/react-router";
import { PendingPhasePage } from "@/components/pending-phase-page";

export const Route = createFileRoute("/_app/lancamentos")({
  component: () => <PendingPhasePage to="/lancamentos" />,
});
