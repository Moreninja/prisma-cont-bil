import { createFileRoute } from "@tanstack/react-router";
import { AuthProvider, useAuth } from "@/hooks/use-auth";
import { EntityProvider } from "@/hooks/use-entity";
import { AppShell } from "@/components/app-shell";
import { SignIn } from "@/components/sign-in";

export const Route = createFileRoute("/_app")({
  component: AppLayout,
});

function AuthenticatedShell() {
  const { user } = useAuth();
  if (!user) return <SignIn />;
  return (
    <EntityProvider user={user}>
      <AppShell />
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
