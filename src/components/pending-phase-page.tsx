import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { NAV_GROUPS, type NavItem } from "@/lib/nav";

export function PendingPhasePage({ to }: { to: NavItem["to"] }) {
  const item = NAV_GROUPS.flatMap((g) => g.items).find((i) => i.to === to);
  const Icon = item?.icon;

  return (
    <div className="mx-auto max-w-4xl">
      <div className="flex items-center gap-2">
        <h1 className="text-lg font-semibold">{item?.title ?? "Tela"}</h1>
        {item?.pendingPhase !== undefined && (
          <Badge variant="outline" className="text-muted-foreground">
            Fase {item.pendingPhase}
          </Badge>
        )}
      </div>
      <Card className="mt-4">
        <CardContent className="flex flex-col items-center gap-2 p-10 text-center">
          {Icon && <Icon className="size-8 text-muted-foreground" />}
          <p className="text-sm font-medium">
            Pendente de implementação
            {item?.pendingPhase !== undefined ? ` — Fase ${item.pendingPhase}` : ""}
          </p>
          <p className="max-w-md text-xs text-muted-foreground">
            Esta tela faz parte das próximas fases do sistema. A estrutura de dados e a navegação já
            estão preparadas.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
