import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_app/orcamento")({
  beforeLoad: () => {
    throw redirect({ to: "/dashboard" });
  },
});
