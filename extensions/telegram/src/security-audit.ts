import { readChannelAllowFromStore } from "openclaw/plugin-sdk/conversation-runtime";
import { resolveNativeSkillsEnabled } from "openclaw/plugin-sdk/native-command-config-runtime";
import { parseAccessGroupAllowFromEntry } from "openclaw/plugin-sdk/security-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { OpenClawConfig } from "../runtime-api.js";
import type { ResolvedTelegramAccount } from "./accounts.js";
import { isNumericTelegramSenderUserId, normalizeTelegramAllowFromEntry } from "./allow-from.js";

export async function collectTelegramSecurityAuditFindings(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  account: ResolvedTelegramAccount;
}) {
  const findings: Array<{
    checkId: string;
    severity: "info" | "warn" | "critical";
    title: string;
    detail: string;
    remediation?: string;
  }> = [];

  const telegramCfg = params.account.config ?? {};
  const accountId =
    normalizeOptionalString(params.accountId) ?? params.account.accountId ?? "default";
  const invalidTelegramAllowFromEntries = new Set<string>();
  const accessGroupAllowFromRefs = new Set<string>();
  const collectInvalidAllowFrom = (entries: unknown) => {
    if (!Array.isArray(entries)) {
      return false;
    }
    for (const entry of entries) {
      const normalized = normalizeTelegramAllowFromEntry(entry);
      if (!normalized || normalized === "*") {
        continue;
      }
      const accessGroupName = parseAccessGroupAllowFromEntry(normalized);
      if (accessGroupName != null) {
        accessGroupAllowFromRefs.add(accessGroupName);
        continue;
      }
      if (!isNumericTelegramSenderUserId(normalized)) {
        invalidTelegramAllowFromEntries.add(normalized);
      }
    }
    return entries.length > 0;
  };
  const appendInvalidAllowFromFinding = () => {
    if (invalidTelegramAllowFromEntries.size === 0) {
      return;
    }
    const examples = Array.from(invalidTelegramAllowFromEntries).slice(0, 5);
    const more =
      invalidTelegramAllowFromEntries.size > examples.length
        ? ` (+${invalidTelegramAllowFromEntries.size - examples.length} more)`
        : "";
    findings.push({
      checkId: "channels.telegram.allowFrom.invalid_entries",
      severity: "warn",
      title: "Telegram allowlist contains non-numeric entries",
      detail:
        "Telegram sender authorization requires numeric Telegram user IDs. " +
        `Found non-numeric allowFrom entries: ${examples.join(", ")}${more}.`,
      remediation:
        "Replace @username entries with numeric Telegram user IDs (use setup to resolve), then re-run the audit.",
    });
  };
  const appendUndefinedAccessGroupFinding = () => {
    const undefinedGroups = Array.from(accessGroupAllowFromRefs).filter(
      (name) => !params.cfg.accessGroups?.[name],
    );
    if (undefinedGroups.length === 0) {
      return;
    }
    findings.push({
      checkId: "channels.telegram.allowFrom.undefined_access_group",
      severity: "warn",
      title: "Telegram allowlist references undefined access groups",
      detail:
        "Referenced access groups are not defined under accessGroups: " +
        undefinedGroups.join(", ") +
        ".",
      remediation:
        "Define the groups under accessGroups, or replace the references with numeric Telegram user IDs.",
    });
  };
  const appendAllowFromFindings = () => {
    appendInvalidAllowFromFinding();
    appendUndefinedAccessGroupFinding();
  };
  collectInvalidAllowFrom(telegramCfg.allowFrom);
  if (params.cfg.commands?.text === false) {
    appendAllowFromFindings();
    return findings;
  }

  const defaultGroupPolicy = params.cfg.channels?.defaults?.groupPolicy;
  const groupPolicy = telegramCfg.groupPolicy ?? defaultGroupPolicy ?? "allowlist";
  const groups = telegramCfg.groups as Record<string, unknown> | undefined;
  const groupsConfigured = Boolean(groups) && Object.keys(groups ?? {}).length > 0;
  const groupAccessPossible =
    groupPolicy === "open" || (groupPolicy === "allowlist" && groupsConfigured);
  if (!groupAccessPossible) {
    appendAllowFromFindings();
    return findings;
  }

  const storeAllowFrom = await readChannelAllowFromStore("telegram", process.env, accountId).catch(
    () => [],
  );
  collectInvalidAllowFrom(storeAllowFrom);
  const groupAllowFrom = Array.isArray(telegramCfg.groupAllowFrom)
    ? telegramCfg.groupAllowFrom
    : [];
  const groupAllowFromHasWildcard = groupAllowFrom.some(
    (value) => (normalizeOptionalString(String(value)) ?? "") === "*",
  );
  collectInvalidAllowFrom(groupAllowFrom);

  const groupScopes = Object.values(groups ?? {}).flatMap((value) => {
    if (!value || typeof value !== "object") {
      return [];
    }
    const topics = (value as Record<string, unknown>).topics;
    const scopes: unknown[] = [value];
    return scopes.concat(topics && typeof topics === "object" ? Object.values(topics) : []);
  });
  let anyGroupOverride = false;
  for (const scope of groupScopes) {
    if (scope && typeof scope === "object") {
      anyGroupOverride =
        collectInvalidAllowFrom((scope as Record<string, unknown>).allowFrom) || anyGroupOverride;
    }
  }

  const hasConfiguredGroupSenderAllowlist = groupAllowFrom.length > 0 || anyGroupOverride;

  appendAllowFromFindings();

  if (groupAllowFromHasWildcard) {
    findings.push({
      checkId: "channels.telegram.groups.allowFrom.wildcard",
      severity: "critical",
      title: "Telegram group allowlist contains wildcard",
      detail:
        'Telegram group sender allowlist contains "*", which allows any group member to run /… commands and control directives.',
      remediation:
        'Remove "*" from channels.telegram.groupAllowFrom and pairing store; prefer explicit numeric Telegram user IDs.',
    });
    return findings;
  }

  if (!hasConfiguredGroupSenderAllowlist) {
    const skillsEnabled = resolveNativeSkillsEnabled({
      providerId: "telegram",
      providerSetting: telegramCfg.commands?.nativeSkills,
      globalSetting: params.cfg.commands?.nativeSkills,
    });
    findings.push({
      checkId: "channels.telegram.groups.allowFrom.missing",
      severity: "critical",
      title: "Telegram group commands have no sender allowlist",
      detail:
        `Telegram group access is enabled but no sender allowlist is configured; this allows any group member to invoke /… commands` +
        (skillsEnabled ? " (including skill commands)." : "."),
      remediation:
        "Set channels.telegram.groupAllowFrom (or per-group groups.<id>.allowFrom) with explicit numeric Telegram user IDs; DM pairing does not apply group authorization.",
    });
  }

  return findings;
}
