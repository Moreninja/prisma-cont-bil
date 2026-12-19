import { createFileRoute } from "@tanstack/react-router";
import { ClassificationRulesPage } from "@/components/classification-rules-page";

export const Route = createFileRoute("/_app/regras-classificacao")({
  component: ClassificationRulesPage,
});
