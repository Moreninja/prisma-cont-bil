import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "@/components/workbench/workbench";
export const Route = createFileRoute("/_app/backup")({
  component: () => <Workbench page="backup" title="Backup e restauração" />,
});
