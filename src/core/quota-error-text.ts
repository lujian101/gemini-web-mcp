import { translate, type ResolvedLocale, type TranslationKey } from "./i18n.js";

const QUOTA_ERROR_KEYS: Record<string, TranslationKey> = {
  cookie_empty: "quota.errorCode.cookieEmpty",
  cookie_curl_missing: "quota.errorCode.cookieCurlMissing",
  cookie_format: "quota.errorCode.cookieFormat",
  cookie_missing_psid: "quota.errorCode.cookieMissingPsid",
  cookie_missing: "quota.errorCode.cookieMissing",
  cookie_invalid: "quota.errorCode.cookieInvalid",
  cookie_expired: "quota.errorCode.cookieExpired",
  auth_expired: "quota.errorCode.authExpired",
  usage_unavailable: "quota.errorCode.usageUnavailable",
  parse_failed: "quota.errorCode.parseFailed",
  response_no_windows: "quota.errorCode.responseNoWindows",
};

export interface QuotaErrorTextInput {
  errorCode?: string | null;
  errorDetail?: string | null;
  errorAttempts?: number | null;
  errorMessage?: string | null;
}

/**
 * Render a quota failure in the requested language. Raw adapter/network failures
 * (no structured code) keep their original detail as-is.
 */
export function formatQuotaErrorText(
  input: QuotaErrorTextInput,
  locale: ResolvedLocale,
  fallbackKey: TranslationKey = "quota.refreshFailed"
): string {
  const code = input.errorCode ?? null;
  if (!code) {
    return input.errorDetail ?? input.errorMessage ?? translate(locale, fallbackKey);
  }
  let message: string;
  if (code === "usage_timeout") {
    message = input.errorDetail
      ? translate(locale, "quota.errorCode.usageTimeout", { detail: input.errorDetail })
      : translate(locale, "quota.errorCode.usageTimeoutNoHint");
  } else {
    const key = QUOTA_ERROR_KEYS[code];
    message = key
      ? translate(locale, key)
      : translate(locale, "quota.errorCode.generic", {
          detail: input.errorDetail ?? input.errorMessage ?? "",
        });
  }
  if (input.errorAttempts && input.errorAttempts > 0) {
    message += translate(locale, "quota.errorCode.exhausted", {
      attempts: input.errorAttempts,
    });
  }
  return message;
}
