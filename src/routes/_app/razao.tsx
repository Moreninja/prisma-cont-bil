import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_app/razao")({
  beforeLoad: () => {
    throw redirect({ to: "/dashboard" });
  },
});
