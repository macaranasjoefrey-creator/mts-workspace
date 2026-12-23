import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  HeadContent,
  Navigate,
  Outlet,
  Scripts,
  useRouterState,
} from "@tanstack/react-router";
import { useState } from "react";
import { Toaster } from "sonner";
import { AuthProvider } from "@/lib/auth/provider";
import { CANONICAL_APP_ORIGIN } from "@/lib/auth/public-origin";
import { ErgoHost } from "@/components/ergo-host";
import { ZendeskVoiceCall } from "@/components/zendesk-voice-call";
import { rewriteAdminPath, rewriteProductionPath } from "@/lib/portal/paths";
import { publicRedirect } from "@/lib/portal/redirects";
import appCss from "../styles.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      {
        name: "viewport",
        content:
          "width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover",
      },
      { title: "Manage Tech Service" },
      { name: "description", content: "Technology that drives business success." },
      { name: "theme-color", content: "#000000" },
      { name: "apple-mobile-web-app-title", content: "Manage Tech Service" },
      { name: "apple-mobile-web-app-status-bar-style", content: "black" },
      { property: "og:title", content: "MTS Shop" },
      { property: "og:image", content: `${CANONICAL_APP_ORIGIN}/og.jpg` },
      { property: "og:image:width", content: "1200" },
      { property: "og:image:height", content: "630" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
    links: [
      { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
      { rel: "stylesheet", href: appCss },
      { rel: "preconnect", href: "https://fonts.googleapis.com" },
      { rel: "preconnect", href: "https://fonts.gstatic.com", crossOrigin: "anonymous" },
      {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=Montserrat:wght@400;500;600;700&family=Roboto:wght@400;500;700&display=swap",
      },
      { rel: "manifest", href: "/manifest.webmanifest" },
      { rel: "apple-touch-icon", href: "/icon-180.png" },
    ],
  }),
  component: RootComponent,
});

/** Reads a "1" flag from sessionStorage; false on the server or when storage is blocked. */
function sessionFlag(key: string) {
  if (typeof window === "undefined") return false;
  try {
    return sessionStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function EntryGate() {
  const path = useRouterState({ select: (state) => state.location.pathname });
  const fromAdmin = sessionFlag("mts-production-admin");
  const fromProduction = sessionFlag("mts-production-portal");
  const rewritten =
    (fromAdmin ? rewriteAdminPath(path) : null) ||
    (fromProduction ? rewriteProductionPath(path) : null);
  if (rewritten && rewritten !== path) return <Navigate to={rewritten} replace />;
  const entry = publicRedirect(path);
  if (entry && entry !== path) return <Navigate to={entry} replace />;
  const open =
    path === "/" ||
    path === "/upgrade" ||
    path === "/production" ||
    path.startsWith("/production/") ||
    path.startsWith("/api") ||
    path.startsWith("/auth") ||
    path.startsWith("/verification/");
  if (!open) return <Navigate to="/upgrade" replace />;
  return <Outlet />;
}

function RootComponent() {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
      }),
  );
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body>
        <ErgoHost />
        <AuthProvider>
          <QueryClientProvider client={client}>
            <EntryGate />
            {/* One call for the whole app: it survives page changes and reloads. */}
            <ZendeskVoiceCall />
            <Toaster position="top-center" />
          </QueryClientProvider>
        </AuthProvider>
        <Scripts />
      </body>
    </html>
  );
}
