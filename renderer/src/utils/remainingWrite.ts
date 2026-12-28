import type { TranslationKey } from "../../../src/core/i18n";

/** 项目页与安全权限页共用的「剩 N 分钟临时可写」文案，走同一词典键避免两处漂移。 */
export function formatRemainingWrite(
  ms: number,
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string
): string {
  const mins = Math.max(1, Math.ceil(ms / 60_000));
  return t("projects.remainingWrite", { minutes: mins });
}
