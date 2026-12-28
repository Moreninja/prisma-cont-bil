import { AlertTriangle, RefreshCw } from "lucide-react";
import { friendlyError } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

interface QueryErrorStateProps {
  error: unknown;
  title?: string;
  fallback?: string;
  onRetry?: () => void;
  className?: string;
}

export function QueryErrorState({
  error,
  title = "Não foi possível carregar os dados",
  fallback = "Verifique sua conexão e as permissões de acesso e tente novamente.",
  onRetry,
  className,
}: QueryErrorStateProps) {
  const detail = friendlyError(error, fallback);
  return (
    <Card role="alert" className={`border-destructive/40 bg-destructive/5 ${className ?? ""}`}>
      <CardContent className="flex flex-col items-center gap-3 p-8 text-center">
        <AlertTriangle className="size-8 text-destructive" />
        <div className="space-y-1">
          <p className="text-sm font-semibold text-foreground">{title}</p>
          <p className="max-w-lg text-xs text-muted-foreground">{detail}</p>
        </div>
        {onRetry && (
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            <RefreshCw className="mr-1.5 size-3.5" />
            Tentar novamente
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
