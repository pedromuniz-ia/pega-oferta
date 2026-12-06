import type { Metadata } from "next";
import "@fontsource-variable/bricolage-grotesque";
import "@fontsource-variable/instrument-sans";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "@fontsource/ibm-plex-mono/600.css";
import "./globals.css";
import { FeatureFlagsProvider } from "@/components/feature-flags";
import { getFeatureFlags } from "@/lib/feature-flags";

// Read env flags per request, never freeze them at `next build` time.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "pega-oferta — Motor open-source de grupos de ofertas",
  description:
    "Garimpe ofertas, limpe textos, troque o link pela sua tag de afiliado, barre repetidas e dispare no Telegram, WhatsApp e vitrine web.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="pt-BR" suppressHydrationWarning>
      <body className="min-h-screen bg-background text-foreground antialiased">
        <FeatureFlagsProvider flags={getFeatureFlags()}>{children}</FeatureFlagsProvider>
      </body>
    </html>
  );
}