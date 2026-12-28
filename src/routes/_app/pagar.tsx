import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_app/pagar")({
  beforeLoad: () => {
    throw redirect({ to: "/dashboard" });
  },
});
