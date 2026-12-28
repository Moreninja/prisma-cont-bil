import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { onAuthStateChanged, type User } from "firebase/auth";
import { auth, signInWithGoogle, signOutFirebase } from "@/lib/firebase";
import { clearOtherUsersMirror, clearUserMirror } from "@/lib/local-mirror";

interface AuthContextValue {
  user: User | null;
  authReady: boolean;
  signInWithGoogle: () => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function clearUserCatalogStorage(uid: string): void {
  if (!uid || typeof window === "undefined" || !window.localStorage) return;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith("prisma:catalog:") && k.includes(`:${uid}:`)) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) {
      window.localStorage.removeItem(k);
    }
  } catch {
    // Ignore restricted storage environments
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (nextUser) => {
      if (nextUser?.uid) {
        void clearOtherUsersMirror(nextUser.uid).catch(() => undefined);
      }
      setUser(nextUser);
      setAuthReady(true);
    });
    return () => unsubscribe();
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      authReady,
      signInWithGoogle: async () => {
        await signInWithGoogle();
      },
      signOut: async () => {
        const prevUid = user?.uid;
        if (prevUid) {
          try {
            await clearUserMirror(prevUid);
          } catch {
            // Never block sign-out on IndexedDB errors
          }
          clearUserCatalogStorage(prevUid);
        }
        await signOutFirebase();
      },
    }),
    [user, authReady],
  );

  if (!authReady) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground">
        Carregando…
      </div>
    );
  }
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useOptionalAuth(): AuthContextValue | null {
  return useContext(AuthContext);
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
