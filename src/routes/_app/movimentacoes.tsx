import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_app/movimentacoes")({
  beforeLoad: () => {
    throw redirect({ to: "/conciliacao" });
  },
});
