import React, { createContext, useContext, useMemo } from "react";
import {
  DEFAULT_RESOLVED_LOCALE,
  createTranslator,
  type ResolvedLocale,
  type TranslateFn,
} from "../../src/core/i18n";

interface I18nContextValue {
  locale: ResolvedLocale;
  t: TranslateFn;
}

const fallbackValue: I18nContextValue = {
  locale: DEFAULT_RESOLVED_LOCALE,
  t: createTranslator(DEFAULT_RESOLVED_LOCALE),
};

const I18nContext = createContext<I18nContextValue>(fallbackValue);

export const I18nProvider: React.FC<{ locale: ResolvedLocale; children: React.ReactNode }> = ({
  locale,
  children,
}) => {
  const value = useMemo<I18nContextValue>(
    () => ({ locale, t: createTranslator(locale) }),
    [locale]
  );
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
