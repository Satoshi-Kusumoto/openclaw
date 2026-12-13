import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../runtime-api.js";
import type { ResolvedTelegramAccount } from "./accounts.js";
import { collectTelegramSecurityAuditFindings } from "./security-audit.js";

const { readChannelAllowFromStoreMock } = vi.hoisted(() => ({
  readChannelAllowFromStoreMock: vi.fn(async () => [] as string[]),
}));

vi.mock("openclaw/plugin-sdk/conversation-runtime", () => ({
  readChannelAllowFromStore: readChannelAllowFromStoreMock,
}));

function audit(
  config: ResolvedTelegramAccount["config"],
  commands?: OpenClawConfig["commands"],
  root?: Partial<OpenClawConfig>,
) {
  const account: ResolvedTelegramAccount = {
    accountId: "default",
    enabled: true,
    token: "t",
    tokenSource: "config",
    tokenStatus: "available",
    config: { enabled: true, botToken: "t", groupPolicy: "allowlist", ...config },
  };
  return collectTelegramSecurityAuditFindings({
    cfg: { channels: { telegram: account.config }, commands, ...root },
    account,
    accountId: "default",
  });
}

describe("Telegram security audit findings", () => {
  beforeEach(() => {
    readChannelAllowFromStoreMock.mockReset().mockResolvedValue([]);
  });

  it.each<[ResolvedTelegramAccount["config"], string, string]>([
    [{ groups: { "-100123": {} } }, "groups.allowFrom.missing", "critical"],
    [
      { groups: { "-100123": {} }, groupAllowFrom: ["@TrustedOperator"] },
      "allowFrom.invalid_entries",
      "warn",
    ],
  ])("audits group policy %j", async (config, suffix, severity) => {
    const findings = await audit(config);
    expect(
      findings.find(({ checkId }) => checkId === `channels.telegram.${suffix}`)?.severity,
    ).toBe(severity);
  });

  it.each([undefined, { text: false }])(
    "warns about invalid DM entries (commands=%j)",
    async (commands) => {
      const findings = await audit(
        { dmPolicy: "allowlist", allowFrom: ["@TrustedOperator"] },
        commands,
      );
      expect(findings).toHaveLength(1);
      expect(findings).toMatchObject([
        { checkId: "channels.telegram.allowFrom.invalid_entries", severity: "warn" },
      ]);
      expect(readChannelAllowFromStoreMock).not.toHaveBeenCalled();
    },
  );

  it("keeps missing group allowlist critical when the pairing store has entries", async () => {
    readChannelAllowFromStoreMock.mockResolvedValue(["123456789"]);
    const findings = await audit({ groups: { "-100123": {} } });
    expect(findings).toMatchObject([
      { checkId: "channels.telegram.groups.allowFrom.missing", severity: "critical" },
    ]);
  });

  it("does not report a group wildcard from the pairing store alone", async () => {
    readChannelAllowFromStoreMock.mockResolvedValue(["*"]);
    const findings = await audit({ groups: { "-100123": {} } });
    expect(findings.map(({ checkId }) => checkId)).not.toContain(
      "channels.telegram.groups.allowFrom.wildcard",
    );
    expect(findings.map(({ checkId }) => checkId)).toContain(
      "channels.telegram.groups.allowFrom.missing",
    );
  });

  it("accepts configured access-group references", async () => {
    const findings = await audit(
      {
        dmPolicy: "allowlist",
        allowFrom: ["accessGroup:operators"],
        groups: { "-100123": {} },
        groupAllowFrom: ["987654321"],
      },
      undefined,
      {
        accessGroups: {
          operators: { type: "message.senders", members: { telegram: ["987654321"] } },
        },
      },
    );
    expect(findings.map(({ checkId }) => checkId)).not.toContain(
      "channels.telegram.allowFrom.invalid_entries",
    );
  });

  it("reports undefined access-group references separately", async () => {
    const findings = await audit({
      dmPolicy: "allowlist",
      allowFrom: ["accessGroup:ghosts"],
      groups: { "-100123": {} },
      groupAllowFrom: ["987654321"],
    });
    expect(findings).toMatchObject([
      { checkId: "channels.telegram.allowFrom.undefined_access_group", severity: "warn" },
    ]);
    expect(findings.map(({ checkId }) => checkId)).not.toContain(
      "channels.telegram.allowFrom.invalid_entries",
    );
  });
});
