"use client";

import { createContext, useContext } from "react";
import type React from "react";
import type { FeatureFlags } from "@/lib/feature-flags";

const FeatureFlagsContext = createContext<FeatureFlags>({ hidePedagio: false, whatsappProvider: "baileys" });

export function FeatureFlagsProvider({ flags, children }: { flags: FeatureFlags; children: React.ReactNode }) {
  return <FeatureFlagsContext.Provider value={flags}>{children}</FeatureFlagsContext.Provider>;
}

export function useFeatureFlags(): FeatureFlags {
  return useContext(FeatureFlagsContext);
}
