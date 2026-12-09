import { createFileRoute } from "@tanstack/react-router";
import { PendingPhasePage } from "@/components/pending-phase-page";

export const Route = createFileRoute("/_app/regras-classificacao")({
  component: () => <PendingPhasePage to="/regras-classificacao" />,
});
