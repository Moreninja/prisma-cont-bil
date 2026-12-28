import { createFileRoute } from "@tanstack/react-router";
import { AuthProvider, useAuth } from "@/hooks/use-auth";
import { EntityProvider, useEntity } from "@/hooks/use-entity";
import { LocalSyncProvider } from "@/hooks/use-local-sync";
import { PeriodProvider } from "@/hooks/use-period";
import { AppShell } from "@/components/app-shell";
import { SignIn } from "@/components/sign-in";

export const Route = createFileRoute("/_app")({
  component: AppLayout,
});

function EntityScopedShell() {
  const { user, entity } = useEntity();
  return (
    <LocalSyncProvider uid={user.uid} entityId={entity.id}>
      <PeriodProvider entityId={entity.id}>
        <AppShell />
      </PeriodProvider>
    </LocalSyncProvider>
  );
}

function AuthenticatedShell() {
  const { user } = useAuth();
  if (!user) return <SignIn />;
  return (
    <EntityProvider user={user}>
      <EntityScopedShell />
    </EntityProvider>
  );
}

function AppLayout() {
  return (
    <AuthProvider>
      <AuthenticatedShell />
    </AuthProvider>
  );
}
