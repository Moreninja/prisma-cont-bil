import { createFileRoute } from "@tanstack/react-router";
import { ImportsPage } from "@/components/imports-page";

export const Route = createFileRoute("/_app/importacoes")({
  component: ImportsPage,
});
