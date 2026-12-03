import { describe, expect, it } from "vitest";

import { LOCALES, LOCALE_LABELS, isLocale, localeFromAcceptLanguage } from "@/i18n/config";

describe("localeFromAcceptLanguage", () => {
  it("defaults to Portugal's Portuguese", () => {
    expect(localeFromAcceptLanguage(null)).toBe("pt");
    expect(localeFromAcceptLanguage("de-DE,de;q=0.9")).toBe("pt");
  });

  it("tells Brazil's Portuguese from Portugal's", () => {
    expect(localeFromAcceptLanguage("pt-BR,pt;q=0.9,en;q=0.8")).toBe("pt-BR");
    expect(localeFromAcceptLanguage("pt-br")).toBe("pt-BR");
    expect(localeFromAcceptLanguage("pt-PT,pt;q=0.9")).toBe("pt");
    expect(localeFromAcceptLanguage("pt")).toBe("pt");
  });

  it("finds Spanish and English from any region", () => {
    expect(localeFromAcceptLanguage("es-MX,es;q=0.9")).toBe("es");
    expect(localeFromAcceptLanguage("es")).toBe("es");
    expect(localeFromAcceptLanguage("en-US,en;q=0.9")).toBe("en");
  });

  it("takes the first language it has, in the header's order", () => {
    expect(localeFromAcceptLanguage("fr-FR,es;q=0.8,en;q=0.5")).toBe("es");
  });
});

describe("locales", () => {
  it("each has its own label", () => {
    for (const locale of LOCALES) expect(LOCALE_LABELS[locale]).toBeTruthy();
    expect(new Set(Object.values(LOCALE_LABELS)).size).toBe(LOCALES.length);
  });

  it("matches cookie values exactly", () => {
    expect(isLocale("pt-BR")).toBe(true);
    expect(isLocale("pt-br")).toBe(false);
    expect(isLocale("pt-PT")).toBe(false);
  });
});
