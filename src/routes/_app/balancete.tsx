import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/balancete")({
  validateSearch: (s: Record<string, unknown>) =>
    ({ account: typeof s["account"] === "string" ? s["account"] : undefined }) as {
      account?: string | undefined;
    },
  component: () => <Workbench page="balancete" title="Balancete" />,
});
