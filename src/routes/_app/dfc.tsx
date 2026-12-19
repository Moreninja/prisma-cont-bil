import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/dfc")({
  component: () => <Workbench page="dfc" title="DFC" />,
});
