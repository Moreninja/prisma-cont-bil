import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_app/fluxo")({
  beforeLoad: () => {
    throw redirect({ to: "/dashboard" });
  },
});
