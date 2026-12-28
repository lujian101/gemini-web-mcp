import { translate, type ResolvedLocale, type TranslationKey } from "./i18n.js";

/** Stable error codes for failures that are displayed directly in the desktop UI. */
export type UserFacingErrorCode =
  | "config.invalidProtocol"
  | "config.loopbackOnly"
  | "config.customUrlRequired"
  | "path.driveRoot"
  | "path.systemDir"
  | "path.credentialDir"
  | "path.sensitiveEntry"
  | "path.customRule"
  | "path.blocked"
  | "project.alreadyProject"
  | "skill.notFound";

const MESSAGE_KEY: Record<UserFacingErrorCode, TranslationKey> = {
  "config.invalidProtocol": "error.config.invalidProtocol",
  "config.loopbackOnly": "error.config.loopbackOnly",
  "config.customUrlRequired": "error.config.customUrlRequired",
  "path.driveRoot": "error.path.driveRoot",
  "path.systemDir": "error.path.systemDir",
  "path.credentialDir": "error.path.credentialDir",
  "path.sensitiveEntry": "error.path.sensitiveEntry",
  "path.customRule": "error.path.customRule",
  "path.blocked": "error.path.blocked",
  "project.alreadyProject": "error.project.alreadyProject",
  "skill.notFound": "error.skill.notFound",
};

/**
 * An error that keeps the existing Chinese message for CLI/tests/MCP callers
 * while carrying a stable code so UI IPC handlers can render it in the active language.
 */
export class UserFacingError extends Error {
  constructor(
    public readonly code: UserFacingErrorCode,
    message: string,
    public readonly params: Record<string, string | number> = {}
  ) {
    super(message);
    this.name = "UserFacingError";
  }
}

export function localizeUserFacingError(
  err: unknown,
  locale: ResolvedLocale,
  fallback: string
): string {
  if (err instanceof UserFacingError) {
    return translate(locale, MESSAGE_KEY[err.code], err.params);
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}
