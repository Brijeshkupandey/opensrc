import { createContext, useContext, type ReactNode } from "react";
import type { AskSafeClient } from "./client";

/** Branding: name, tagline, logo initials, starter questions and brand colours. */
export interface ProductInfo {
  name: string;
  tagline: string;
  /** One to three characters shown in the logo square. */
  logo: string;
  starters: string[];
  /** Brand colours (50, 100, 500, 600, 700). */
  brand: { 50: string; 100: string; 500: string; 600: string; 700: string };
}

export const DEFAULT_BRAND: ProductInfo["brand"] = {
  50: "#f0fdfa",
  100: "#ccfbf1",
  500: "#14b8a6",
  600: "#0d9488",
  700: "#0f766e",
};

interface Ctx {
  client: AskSafeClient;
  product: ProductInfo;
}

const AskSafeContext = createContext<Ctx | undefined>(undefined);

export function AskSafeProvider({ client, product, children }: Ctx & { children: ReactNode }) {
  return <AskSafeContext.Provider value={{ client, product }}>{children}</AskSafeContext.Provider>;
}

function useCtx(): Ctx {
  const c = useContext(AskSafeContext);
  if (!c) throw new Error("AskSafe components must be inside <AskSafeProvider> or <AskSafeApp>.");
  return c;
}

export const useClient = () => useCtx().client;
export const useProduct = () => useCtx().product;
