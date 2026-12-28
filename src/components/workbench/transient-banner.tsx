import { Link } from "@tanstack/react-router";
import { AlertTriangle } from "lucide-react";
import {
  createAndConfigureDefaultTransient,
  resolveTransientAccount,
  type TransientKind,
} from "@/integrations/firebase/titles";
import type { Books } from "./shared";

interface TransientAccountBannerProps {
  x: Books;
  kinds: TransientKind[];
  showSettingsLink?: boolean;
}

const LABELS: Record<TransientKind, { title: string; nature: string; defaultName: string }> = {
  payable: {
    title: "Obrigações a pagar",
    nature: "Passivo",
    defaultName: "Obrigações a Pagar",
  },
  receivable: {
    title: "Direitos a receber",
    nature: "Ativo",
    defaultName: "Direitos a Receber",
  },
};

export function TransientAccountBanner({
  x,
  kinds,
  showSettingsLink = true,
}: TransientAccountBannerProps) {
  const policyControl = x.byId.get("policy");
  const policy = policyControl?.data ?? {};
  const missing = kinds.filter((kind) => !resolveTransientAccount(policy, kind, x.accountById));

  if (missing.length === 0) return null;

  return (
    <div
      role="status"
      className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm text-foreground space-y-2"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="space-y-1">
          <p className="font-medium">
            {missing.length === 1
              ? `Conta transitória "${LABELS[missing[0]!].title}" não configurada.`
              : "Contas transitórias de títulos não configuradas."}
          </p>
          <p className="text-xs text-muted-foreground">
            {missing.length === 1
              ? `Para criar e provisionar títulos na competência, defina uma conta analítica ativa de ${LABELS[missing[0]!].nature} em Configurações ou crie a conta padrão "${LABELS[missing[0]!].defaultName}" abaixo.`
              : "Para criar e provisionar títulos a pagar e a receber na competência, defina as contas analíticas de Passivo (Obrigações a pagar) e Ativo (Direitos a receber) abaixo."}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {missing.map((kind) => (
          <button
            key={kind}
            type="button"
            className="primary"
            disabled={x.busy}
            onClick={() => {
              void x.run(async () => {
                const created = await createAndConfigureDefaultTransient({
                  entityId: x.e,
                  ownerId: x.u,
                  currency: x.entity.functionalCurrency,
                  kind,
                  accounts: x.accounts,
                  policyControl,
                });
                return {
                  status: "done" as const,
                  message: `Conta "${created.code} ${created.description}" configurada para ${LABELS[kind].title}.`,
                };
              });
            }}
          >
            Criar e configurar {LABELS[kind].defaultName}
          </button>
        ))}
        {showSettingsLink && (
          <Link
            to="/configuracoes"
            className="inline-flex items-center rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted"
          >
            Configurar em Parâmetros
          </Link>
        )}
      </div>
    </div>
  );
}
