import { randomBytes } from "node:crypto";

import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import { LedgerEntryType, ParticipantCurrencyEntryType } from "@prisma/client";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

import type { AppEnv } from "./config/env.js";
import type { DiscordOAuthClient } from "./auth/discord-oauth.js";
import type { BotRuntimeApi } from "./bot/runtime.js";
import type { AppServices } from "./services/app-services.js";
import type { StorageService } from "./services/storage-service.js";
import { resolveCapabilities } from "./domain/permissions.js";
import { suggestGroupRoles } from "./domain/group-suggestions.js";
import { SETUP_PRESETS, listSetupPresets, type SetupPresetKey } from "./domain/setup-presets.js";
import { AppError } from "./utils/app-error.js";
import { decimal, decimalToNumber } from "./utils/decimal.js";

const authCallbackSchema = z.object({
  code: z.string().min(1).optional(),
  state: z.string().min(1).optional(),
  error: z.string().optional(),
});

const SESSION_COOKIE_NAME = "dashboard_session";
const OAUTH_STATE_COOKIE_NAME = "discord_oauth_state";
const SESSION_TTL_MS = 1000 * 60 * 60 * 12;
const OAUTH_STATE_TTL_SECONDS = 60 * 10;

const settingsSchema = z.object({
  appName: z.string().min(1),
  pointsName: z.string().min(1),
  pointsSymbol: z.string().min(1),
  currencyName: z.string().min(1),
  currencySymbol: z.string().min(1),
  groupPointsPerCurrencyDonation: z.number().positive(),
  mentorRoleIds: z.array(z.string()),
  passivePointsReward: z.number().nonnegative(),
  passiveCurrencyReward: z.number().nonnegative(),
  passiveCooldownSeconds: z.number().int().positive(),
  passiveMinimumCharacters: z.number().int().nonnegative(),
  passiveAllowedChannelIds: z.array(z.string()),
  passiveDeniedChannelIds: z.array(z.string()),
  allowGrouplessEarning: z.boolean().optional(),
  bettingChannelIds: z.array(z.string()).default([]),
  luckyDrawChannelIds: z.array(z.string()).default([]),
  pointsChannelIds: z.array(z.string()).default([]),
  shopChannelIds: z.array(z.string()).default([]),
  wrongChannelPenalty: z.number().nonnegative().default(0),
  commandLogChannelId: z.string().nullable(),
  redemptionChannelId: z.string().nullable(),
  listingChannelId: z.string().nullable(),
  announcementsChannelId: z.string().nullable(),
  submissionFeedChannelId: z.string().nullable(),
  betWinChance: z.number().int().min(0).max(100),
  bettingCooldownSeconds: z.number().int().nonnegative(),
});

const roleCapabilitySchema = z.object({
  roleId: z.string().min(1),
  roleName: z.string().min(1),
  canManageDashboard: z.boolean(),
  canAward: z.boolean(),
  maxAward: z.number().nonnegative().nullable(),
  actionCooldownSeconds: z.number().int().nonnegative().nullable().optional(),
  canDeduct: z.boolean(),
  canMultiAward: z.boolean(),
  canSell: z.boolean(),
  canReceiveAwards: z.boolean(),
  isGroupRole: z.boolean(),
  riggedBetWinChance: z.number().int().min(0).max(100).nullable().optional(),
});

const groupSchema = z.object({
  id: z.string().optional(),
  displayName: z.string().min(1),
  slug: z.string().optional(),
  mentorName: z.string().nullable().optional(),
  roleId: z.string().min(1),
  aliases: z.array(z.string()),
  active: z.boolean().default(true),
});

const shopItemSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
  description: z.string().min(1),
  audience: z.enum(["INDIVIDUAL", "GROUP"]).optional().default("GROUP"),
  cost: z.number().nonnegative(),
  stock: z.number().int().nonnegative().nullable(),
  enabled: z.boolean(),
  fulfillmentInstructions: z.string().nullable().optional(),
  emoji: z.string().nullable().optional(),
  ownerUserId: z
    .string()
    .nullable()
    .optional()
    .refine((value) => !value || /^\d{17,20}$/.test(value), {
      message: "Owner must be a Discord user ID (17–20 digits)",
    }),
  ownerUsername: z.string().nullable().optional(),
  fulfillerRoleId: z
    .string()
    .nullable()
    .optional()
    .refine((value) => !value || /^\d{17,20}$/.test(value), {
      message: "Fulfiller role must be a Discord role ID (17–20 digits)",
    }),
  autoFulfil: z.boolean().optional(),
});

const listingSchema = z.object({
  title: z.string().min(1),
  description: z.string().min(1),
  quantity: z.number().int().positive().nullable().optional(),
  actorUserId: z.string().min(1),
  actorUsername: z.string().optional(),
  actorRoleIds: z.array(z.string()),
});

const awardSchema = z.object({
  actorUserId: z.string().optional(),
  actorUsername: z.string().optional(),
  actorRoleIds: z.array(z.string()),
  targetGroupIds: z.array(z.string()).default([]),
  targetParticipantId: z.string().min(1).optional(),
  pointsDelta: z.number().default(0),
  currencyDelta: z.number().optional().default(0),
  description: z.string().min(1),
});

const paySchema = z.object({
  actorUserId: z.string().optional(),
  actorUsername: z.string().optional(),
  actorRoleIds: z.array(z.string()),
  sourceParticipantId: z.string().min(1),
  targetParticipantId: z.string().min(1),
  amount: z.number().positive(),
  description: z.string().optional(),
});

const donateSchema = z.object({
  actorUserId: z.string().optional(),
  actorUsername: z.string().optional(),
  actorRoleIds: z.array(z.string()),
  sourceParticipantId: z.string().min(1),
  groupId: z.string().min(1),
  amount: z.number().positive(),
  description: z.string().optional(),
});

const redeemSchema = z.object({
  participantId: z.string().min(1),
  shopItemId: z.string().min(1),
  requestedByUserId: z.string().min(1),
  requestedByUsername: z.string().optional(),
  quantity: z.number().int().positive().optional(),
  purchaseMode: z.enum(["INDIVIDUAL", "GROUP"]).optional().default("GROUP"),
});

const approveGroupPurchaseSchema = z.object({
  redemptionId: z.string().min(1),
  participantId: z.string().min(1),
  approvedByUserId: z.string().min(1),
  approvedByUsername: z.string().optional(),
});

const redemptionStatusUpdateSchema = z.object({
  status: z.enum(["FULFILLED", "CANCELED"]),
});

const assignmentSchema = z.object({
  id: z.string().optional(),
  title: z.string().min(1),
  description: z.string().default(""),
  baseCurrencyReward: z.number().nonnegative(),
  basePointsReward: z.number().nonnegative(),
  bonusCurrencyReward: z.number().nonnegative(),
  bonusPointsReward: z.number().nonnegative(),
  deadline: z.string().nullable().optional(),
  active: z.boolean(),
  sortOrder: z.number().int().optional(),
});

const submissionReviewSchema = z.object({
  status: z.enum(["APPROVED", "OUTSTANDING", "REJECTED"]),
  reviewNote: z.string().optional(),
});

const participantRegisterSchema = z.object({
  discordUserId: z.string().min(1),
  discordUsername: z.string().optional(),
  indexId: z.string().min(1),
  groupId: z.string().min(1),
});

const economyResetSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("reverse-entries-since"),
    since: z.string().datetime({ offset: true }),
    participantTypes: z.array(z.nativeEnum(ParticipantCurrencyEntryType)).optional(),
    groupTypes: z.array(z.nativeEnum(LedgerEntryType)).optional(),
    note: z.string().max(500).optional(),
    dryRun: z.boolean(),
  }),
  z.object({
    mode: z.literal("cap-balances"),
    maxParticipantCurrency: z.number().nonnegative().optional(),
    maxGroupPoints: z.number().nonnegative().optional(),
    maxGroupCurrency: z.number().nonnegative().optional(),
    note: z.string().max(500).optional(),
    dryRun: z.boolean(),
  }),
  z.object({
    mode: z.literal("modulo-balance"),
    modulus: z.number().int().positive(),
    applyToParticipantCurrency: z.boolean().optional(),
    applyToGroupPoints: z.boolean().optional(),
    applyToGroupCurrency: z.boolean().optional(),
    note: z.string().max(500).optional(),
    dryRun: z.boolean(),
  }),
  z.object({
    mode: z.literal("set-balances"),
    targetParticipantCurrency: z.number().optional(),
    targetGroupPoints: z.number().optional(),
    targetGroupCurrency: z.number().optional(),
    note: z.string().max(500).optional(),
    dryRun: z.boolean(),
  }),
  z.object({
    mode: z.literal("rescale-balances"),
    factor: z.number().nonnegative(),
    applyToParticipantCurrency: z.boolean().optional(),
    applyToGroupPoints: z.boolean().optional(),
    applyToGroupCurrency: z.boolean().optional(),
    note: z.string().max(500).optional(),
    dryRun: z.boolean(),
  }),
]);

const PARTICIPANT_SANCTION_FLAGS = [
  "CANNOT_BET",
  "CANNOT_EARN_PASSIVE",
  "CANNOT_BUY",
  "CANNOT_TRANSFER",
  "CANNOT_RECEIVE_REWARDS",
] as const;

const sanctionApplySchema = z.object({
  flag: z.enum(PARTICIPANT_SANCTION_FLAGS),
  reason: z.string().max(500).optional(),
  expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
});

const reactionRewardRuleSchema = z.object({
  channelId: z.string().min(1),
  botUserId: z.string().min(1),
  emoji: z.string().min(1),
  payoutTarget: z.enum(["PARTICIPANT_CURRENCY", "GROUP_POINTS"]).optional(),
  currencyDelta: z
    .number()
    .refine((value) => Number.isFinite(value), {
      message: "currencyDelta must be a finite number",
    })
    .optional(),
  pointsDelta: z
    .number()
    .refine((value) => Number.isFinite(value), {
      message: "pointsDelta must be a finite number",
    })
    .optional(),
  amountMode: z.enum(["FIXED", "COUNT_MULTIPLIER"]).optional(),
  maxCurrencyDelta: z
    .number()
    .refine((value) => Number.isFinite(value) && value !== 0, {
      message: "maxCurrencyDelta must be a non-zero finite number",
    })
    .nullable()
    .optional(),
  maxPointsDelta: z
    .number()
    .refine((value) => Number.isFinite(value) && value !== 0, {
      message: "maxPointsDelta must be a non-zero finite number",
    })
    .nullable()
    .optional(),
  description: z.string().nullable().optional(),
  enabled: z.boolean().optional(),
}).superRefine((value, context) => {
  const payoutTarget = value.payoutTarget ?? "PARTICIPANT_CURRENCY";
  if (payoutTarget === "PARTICIPANT_CURRENCY" && value.currencyDelta === 0) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "currencyDelta must be a non-zero number",
      path: ["currencyDelta"],
    });
  }
  if (payoutTarget === "GROUP_POINTS" && value.pointsDelta === 0) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "pointsDelta must be a non-zero number",
      path: ["pointsDelta"],
    });
  }
});

type SessionRecord = {
  userId: string;
  username: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  userGuildIds: string[];
  activeGuildId: string | null;
  expiresAt: number;
};

export function createApp(params: {
  env: AppEnv;
  services: AppServices;
  botRuntime: BotRuntimeApi | null;
  discordOAuthClient?: DiscordOAuthClient | null;
  storageService?: StorageService | null;
}) {
  const app = Fastify({ logger: true, trustProxy: true });
  const { services } = params;
  const dashboardSessions = new Map<string, SessionRecord>();

  const buildAppUrl = (path = "/") => {
    const appUrl = params.env.APP_PUBLIC_URL ?? (params.env.APP_DOMAIN ? `https://${params.env.APP_DOMAIN}` : undefined);
    if (!appUrl) {
      return path;
    }

    return new URL(path, appUrl).toString();
  };

  const buildDiscordRedirectUri = (request: FastifyRequest) => {
    if (params.env.DISCORD_OAUTH_REDIRECT_URI) {
      return params.env.DISCORD_OAUTH_REDIRECT_URI;
    }

    const protocolHeader = request.headers["x-forwarded-proto"];
    const hostHeader = request.headers["x-forwarded-host"] ?? request.headers.host;
    const protocol = typeof protocolHeader === "string" ? protocolHeader.split(",")[0] : request.protocol;
    const host = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;

    if (!host) {
      throw new AppError("Could not determine the OAuth callback URL.", 500);
    }

    return `${protocol}://${host}/api/auth/discord/callback`;
  };

  const buildAuthRedirectUrl = (errorMessage?: string) => {
    const baseUrl = buildAppUrl("/");
    if (!errorMessage) {
      return baseUrl;
    }

    const url = new URL(baseUrl, "http://localhost");
    url.searchParams.set("auth_error", errorMessage);
    return baseUrl.startsWith("http") ? url.toString() : `${url.pathname}${url.search}`;
  };

  const shouldUseSecureCookies = (request: FastifyRequest) => {
    const configuredUrl =
      params.env.APP_PUBLIC_URL ??
      params.env.DISCORD_OAUTH_REDIRECT_URI ??
      (params.env.APP_DOMAIN ? `https://${params.env.APP_DOMAIN}` : undefined);

    if (configuredUrl) {
      return new URL(configuredUrl).protocol === "https:";
    }

    const protocolHeader = request.headers["x-forwarded-proto"];
    const forwardedProtocol = typeof protocolHeader === "string" ? protocolHeader.split(",")[0] : request.protocol;
    return forwardedProtocol === "https";
  };

  const destroyDashboardSession = (sessionId?: string) => {
    if (!sessionId) {
      return;
    }

    dashboardSessions.delete(sessionId);
  };

  const clearDashboardSession = (request: FastifyRequest, reply: FastifyReply) => {
    destroyDashboardSession(request.cookies[SESSION_COOKIE_NAME]);
    reply.clearCookie(SESSION_COOKIE_NAME, { path: "/" });
  };

  const createDashboardSession = (input: {
    userId: string;
    username: string | null;
    displayName: string | null;
    avatarUrl: string | null;
    userGuildIds: string[];
    activeGuildId: string | null;
  }) => {
    const sessionId = randomBytes(24).toString("hex");
    dashboardSessions.set(sessionId, {
      userId: input.userId,
      username: input.username,
      displayName: input.displayName,
      avatarUrl: input.avatarUrl,
      userGuildIds: input.userGuildIds,
      activeGuildId: input.activeGuildId,
      expiresAt: Date.now() + SESSION_TTL_MS,
    });
    return sessionId;
  };

  const getSessionRecord = (sessionId?: string): SessionRecord | null => {
    if (!sessionId) {
      return null;
    }

    const session = dashboardSessions.get(sessionId);
    if (!session) {
      return null;
    }

    if (session.expiresAt <= Date.now()) {
      dashboardSessions.delete(sessionId);
      return null;
    }

    return session;
  };

  // Callers read the session before awaiting, so apply changes to the record as
  // it is now: a logout or guild switch that landed meanwhile must not be undone.
  const touchSession = (sessionId: string, changes: Pick<Partial<SessionRecord>, "activeGuildId"> = {}) => {
    const current = getSessionRecord(sessionId);
    if (!current) {
      return;
    }

    dashboardSessions.set(sessionId, {
      ...current,
      ...changes,
      expiresAt: Date.now() + SESSION_TTL_MS,
    });
  };

  const buildDashboardAccess = (params: {
    isGuildOwner: boolean;
    hasAdministrator: boolean;
    hasManageGuild: boolean;
    canManageDashboardRole: boolean;
    roleIds: string[];
    mentorRoleIds: string[];
  }) => {
    const isAdmin =
      params.canManageDashboardRole || params.isGuildOwner || params.hasAdministrator || params.hasManageGuild;
    const isMentor = isAdmin || params.roleIds.some((roleId) => params.mentorRoleIds.includes(roleId));
    const dashboardAccessLevel = isAdmin ? "admin" : isMentor ? "mentor" : "viewer";

    return {
      dashboardAccessLevel,
      canManageDashboard: isAdmin || isMentor,
      canManageSettings: isAdmin,
      canManageGroups: isAdmin,
      canManageShop: isMentor,
      canManageAssignments: isMentor,
      canViewLeaderboard: true,
    };
  };

  const resolveDashboardSession = async (request: FastifyRequest) => {
    if (params.env.NODE_ENV === "test") {
      const headerToken = typeof request.headers["x-admin-token"] === "string" ? request.headers["x-admin-token"] : undefined;
      if (headerToken && params.env.ADMIN_TOKEN && headerToken === params.env.ADMIN_TOKEN) {
        const testGuildId = params.env.GUILD_ID ?? "guild-test";
        return {
          userId: "test-admin",
          username: "Test Admin",
          displayName: "Test Admin",
          avatarUrl: null,
          roleIds: [],
          isGuildOwner: false,
          hasAdministrator: true,
          hasManageGuild: true,
          activeGuildId: testGuildId,
          ...buildDashboardAccess({
            isGuildOwner: false,
            hasAdministrator: true,
            hasManageGuild: true,
            canManageDashboardRole: true,
            roleIds: [],
            mentorRoleIds: [],
          }),
        };
      }
    }

    const sessionId = request.cookies[SESSION_COOKIE_NAME];
    const session = getSessionRecord(sessionId);
    if (!session) {
      throw new AppError("Unauthorized", 401);
    }

    if (!session.activeGuildId) {
      throw new AppError("No guild selected.", 409);
    }

    const member = await params.botRuntime?.getDashboardMember(session.activeGuildId, session.userId);
    if (!member) {
      destroyDashboardSession(sessionId);
      throw new AppError("You must be a member of the selected Discord server to use the dashboard.", 401);
    }

    const settings = await services.configService.getOrCreate(session.activeGuildId);
    const capabilities = await services.roleCapabilityService.listForRoleIds(session.activeGuildId, member.roleIds);
    const resolved = resolveCapabilities(capabilities);
    const access = buildDashboardAccess({
      isGuildOwner: member.isGuildOwner,
      hasAdministrator: member.hasAdministrator,
      hasManageGuild: member.hasManageGuild,
      canManageDashboardRole: resolved.canManageDashboard,
      roleIds: member.roleIds,
      mentorRoleIds: settings.mentorRoleIds,
    });

    touchSession(sessionId!);

    return {
      ...member,
      ...access,
      activeGuildId: session.activeGuildId,
    };
  };

  type ResolvedSession = Awaited<ReturnType<typeof resolveDashboardSession>>;
  const sessionAttachKey = Symbol("dashboardSession");

  const attachSession = async (request: FastifyRequest): Promise<ResolvedSession> => {
    const requestWithSession = request as FastifyRequest & {
      [sessionAttachKey]?: ResolvedSession;
    };
    if (requestWithSession[sessionAttachKey]) {
      return requestWithSession[sessionAttachKey];
    }
    const session = await resolveDashboardSession(request);
    const expectedGuildId = request.headers["x-points-accelerator-guild-id"];
    if (expectedGuildId !== undefined && expectedGuildId !== session.activeGuildId) {
      throw new AppError("Selected guild changed. Select the MCP-configured guild in the dashboard before retrying.", 409);
    }
    requestWithSession[sessionAttachKey] = session;
    return session;
  };

  const sessionFor = (request: FastifyRequest): ResolvedSession => {
    const requestWithSession = request as FastifyRequest & {
      [sessionAttachKey]?: ResolvedSession;
    };
    const session = requestWithSession[sessionAttachKey];
    if (!session) {
      throw new AppError("Session was not attached to this request. This is a server bug.", 500);
    }
    return session;
  };

  const guildIdOf = (request: FastifyRequest): string => sessionFor(request).activeGuildId;

  const requireDashboardMember = async (request: FastifyRequest) => {
    await attachSession(request);
  };

  const requireAdmin = async (request: FastifyRequest) => {
    const session = await attachSession(request);
    if (!session.canManageSettings) {
      throw new AppError("Only dashboard admins can manage settings and groups.", 403);
    }
  };

  const requireMentor = async (request: FastifyRequest) => {
    const session = await attachSession(request);
    if (!session.canManageShop || !session.canManageAssignments) {
      throw new AppError("Only mentors and dashboard admins can manage the shop and assignments.", 403);
    }
  };

  // Admin action routes act as the signed-in administrator: the actor always
  // comes from the session, never the request body, and admin authority
  // overrides staff award limits. Admins can already edit capability rows, so
  // the override grants nothing new; trusting the body let callers attribute
  // ledger and audit entries to someone else.
  const adminActorRequests = new WeakSet<FastifyRequest>();
  const bindActorToSession = (request: FastifyRequest) => {
    const session = sessionFor(request);
    if (request.body && typeof request.body === "object" && !Array.isArray(request.body) && !Buffer.isBuffer(request.body)) {
      request.body = {
        ...request.body,
        actorUserId: session.userId,
        actorUsername: session.username,
        actorRoleIds: session.roleIds,
        requestedByUserId: session.userId,
        requestedByUsername: session.username,
        approvedByUserId: session.userId,
        approvedByUsername: session.username,
      };
    }
    adminActorRequests.add(request);
  };
  const requireAdminActor = async (request: FastifyRequest) => {
    await requireAdmin(request);
    bindActorToSession(request);
  };

  const mcpDispatchTokens = new Set<string>();
  app.addHook("preHandler", async (request) => {
    const token = request.headers["x-points-accelerator-mcp-admin"];
    if (token === undefined) return;
    if (typeof token !== "string" || !mcpDispatchTokens.delete(token)) {
      throw new AppError("Invalid internal MCP dispatch.", 403);
    }
    if (!request.headers["x-points-accelerator-guild-id"]) {
      throw new AppError("MCP requests require an expected guild ID.", 400);
    }
    await requireAdminActor(request);
  });

  type AccessibleGuild = {
    guildId: string;
    name: string;
    iconUrl: string | null;
  };

  const resolveAccessibleGuilds = async (
    userGuildIds: string[],
    _userId: string,
  ): Promise<AccessibleGuild[]> => {
    const userGuildSet = new Set(userGuildIds);

    // listBotGuilds() is the source of truth for "the bot is actually present in this
    // guild right now". When the runtime can answer, trust it. When it can't (runtime
    // detached or not ready, e.g. during boot), fall back to GuildConfig rows so
    // sessions aren't invalidated mid-startup; stale rows for guilds the bot has left
    // are filtered out once the bot is ready.
    let botGuilds: Array<{ id: string; name: string; iconUrl: string | null }> | null = null;
    if (params.botRuntime) {
      try {
        botGuilds = await params.botRuntime.listBotGuilds();
      } catch {
        botGuilds = null;
      }
    }

    const candidates: AccessibleGuild[] = [];
    const seen = new Set<string>();

    if (botGuilds !== null) {
      for (const guild of botGuilds) {
        if (!userGuildSet.has(guild.id) || seen.has(guild.id)) continue;
        seen.add(guild.id);
        candidates.push({ guildId: guild.id, name: guild.name, iconUrl: guild.iconUrl });
      }
    } else {
      // Bot runtime unavailable — derive candidates from configured guilds intersected
      // with the user's guilds. Only this branch needs the full config list.
      const knownConfigs = await services.configService.listByGuildIds(userGuildIds);
      for (const config of knownConfigs) {
        if (seen.has(config.guildId)) continue;
        seen.add(config.guildId);
        candidates.push({ guildId: config.guildId, name: config.appName, iconUrl: null });
      }
    }

    // Test bridge: when test-admin auth is in play, allow the env-provided guild to act
    // as the active one as long as a config row exists.
    if (params.env.NODE_ENV === "test" && params.env.GUILD_ID && !seen.has(params.env.GUILD_ID)) {
      const seeded = await services.configService.listByGuildIds([params.env.GUILD_ID]);
      if (seeded.length > 0) {
        seen.add(params.env.GUILD_ID);
        candidates.push({ guildId: params.env.GUILD_ID, name: seeded[0]!.appName, iconUrl: null });
      }
    }

    return candidates;
  };

  const serialiseSettings = (settings: Awaited<ReturnType<AppServices["configService"]["getOrCreate"]>>) => ({
    appName: settings.appName,
    pointsName: settings.pointsName,
    pointsSymbol: settings.pointsSymbol,
    currencyName: settings.currencyName,
    currencySymbol: settings.currencySymbol,
    groupPointsPerCurrencyDonation: decimalToNumber(settings.groupPointsPerCurrencyDonation),
    mentorRoleIds: settings.mentorRoleIds,
    passivePointsReward: decimalToNumber(settings.passivePointsReward),
    passiveCurrencyReward: decimalToNumber(settings.passiveCurrencyReward),
    passiveCooldownSeconds: settings.passiveCooldownSeconds,
    passiveMinimumCharacters: settings.passiveMinimumCharacters,
    passiveAllowedChannelIds: settings.passiveAllowedChannelIds,
    passiveDeniedChannelIds: settings.passiveDeniedChannelIds,
    allowGrouplessEarning: settings.allowGrouplessEarning,
    bettingChannelIds: settings.bettingChannelIds,
    luckyDrawChannelIds: settings.luckyDrawChannelIds,
    pointsChannelIds: settings.pointsChannelIds,
    shopChannelIds: settings.shopChannelIds,
    wrongChannelPenalty: decimalToNumber(settings.wrongChannelPenalty),
    commandLogChannelId: settings.commandLogChannelId,
    redemptionChannelId: settings.redemptionChannelId,
    listingChannelId: settings.listingChannelId,
    announcementsChannelId: settings.announcementsChannelId,
    submissionFeedChannelId: settings.submissionFeedChannelId,
    betWinChance: settings.betWinChance,
    bettingCooldownSeconds: settings.bettingCooldownSeconds,
  });

  const serialiseGroup = (group: Awaited<ReturnType<AppServices["groupService"]["list"]>>[number]) => ({
    id: group.id,
    displayName: group.displayName,
    slug: group.slug,
    mentorName: group.mentorName,
    roleId: group.roleId,
    active: group.active,
    aliases: group.aliases,
    pointsBalance: group.pointsBalance,
  });

  const serialiseLeaderboardEntry = (group: Awaited<ReturnType<AppServices["economyService"]["getLeaderboard"]>>[number]) => ({
    id: group.id,
    displayName: group.displayName,
    pointsBalance: group.pointsBalance,
  });

  const serialiseLedgerEntry = (entry: Awaited<ReturnType<AppServices["economyService"]["getLedger"]>>[number]) => ({
    id: entry.id,
    type: entry.type,
    description: entry.description,
    createdByUsername: entry.createdByUsername,
    createdAt: entry.createdAt.toISOString(),
    splits: entry.splits.map((split) => ({
      id: split.id,
      group: {
        displayName: split.group.displayName,
      },
      pointsDelta: split.pointsDelta,
      currencyDelta: split.currencyDelta,
    })),
  });

  const serialiseShopRedemption = (
    redemption: NonNullable<Awaited<ReturnType<AppServices["shopService"]["getRedemption"]>>>,
  ) => {
    return {
      id: redemption.id,
      purchaseMode: redemption.purchaseMode,
      quantity: redemption.quantity,
      totalCost: decimalToNumber(redemption.totalCost),
      approvalThreshold: redemption.approvalThreshold,
      status: redemption.status,
      notes: redemption.notes,
      createdAt: redemption.createdAt.toISOString(),
      updatedAt: redemption.updatedAt.toISOString(),
      requestedByUserId: redemption.requestedByUserId,
      requestedByUsername: redemption.requestedByUsername,
      approvalMessageChannelId: redemption.approvalMessageChannelId,
      approvalMessageId: redemption.approvalMessageId,
      shopItem: {
        id: redemption.shopItem.id,
        name: redemption.shopItem.name,
        audience: redemption.shopItem.audience,
        fulfillmentInstructions: redemption.shopItem.fulfillmentInstructions,
        emoji: redemption.shopItem.emoji,
        ownerUserId: redemption.shopItem.ownerUserId,
        ownerUsername: redemption.shopItem.ownerUsername,
        fulfillerRoleId: redemption.shopItem.fulfillerRoleId,
        autoFulfil: redemption.shopItem.autoFulfil,
      },
      group: {
        id: redemption.group.id,
        displayName: redemption.group.displayName,
      },
      requestedByParticipant: redemption.requestedByParticipant
        ? {
            id: redemption.requestedByParticipant.id,
            discordUserId: redemption.requestedByParticipant.discordUserId,
            discordUsername: redemption.requestedByParticipant.discordUsername,
            indexId: redemption.requestedByParticipant.indexId,
          }
        : null,
      approvals: redemption.approvals.map((approval) => ({
        participant: {
          id: approval.participant.id,
          discordUserId: approval.participant.discordUserId,
          discordUsername: approval.participant.discordUsername,
          indexId: approval.participant.indexId,
        },
      })),
    };
  };

  app.register(cors, {
    origin: true,
    credentials: true,
  });
  app.register(cookie);
  app.register(multipart, {
    limits: {
      fileSize: 10 * 1024 * 1024, // 10 MB
      files: 1,
    },
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      reply.status(error.statusCode).send({ message: error.message });
      return;
    }

    if (error instanceof z.ZodError) {
      reply.status(400).send({ message: "Invalid request", issues: error.issues });
      return;
    }

    // Fastify's own errors (bad content-type, malformed body, etc.) carry an
    // accurate 4xx statusCode. Preserve it instead of masking every one as a 500.
    const statusCode = typeof (error as { statusCode?: unknown }).statusCode === "number"
      ? (error as { statusCode: number }).statusCode
      : 500;
    if (statusCode >= 400 && statusCode < 500) {
      const message = error instanceof Error ? error.message : "Bad request";
      reply.status(statusCode).send({ message });
      return;
    }

    request.log?.error?.(error);
    reply.status(500).send({ message: "Internal server error" });
  });

  app.get("/api/health", async () => {
    await services.prisma.$queryRaw`SELECT 1`;
    return { status: "ok" };
  });

  app.get("/api/auth/discord", async (request, reply) => {
    if (!params.discordOAuthClient) {
      throw new AppError("Discord login is not configured.", 503);
    }

    const state = randomBytes(18).toString("hex");
    const redirectUri = buildDiscordRedirectUri(request);
    const secureCookies = shouldUseSecureCookies(request);

    reply.setCookie(OAUTH_STATE_COOKIE_NAME, state, {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: secureCookies,
      maxAge: OAUTH_STATE_TTL_SECONDS,
    });

    return reply.redirect(params.discordOAuthClient.buildAuthorizeUrl({ state, redirectUri }));
  });

  app.get("/api/auth/discord/callback", async (request, reply) => {
    if (!params.discordOAuthClient) {
      throw new AppError("Discord login is not configured.", 503);
    }

    const query = authCallbackSchema.parse(request.query);
    const cookieState = request.cookies[OAUTH_STATE_COOKIE_NAME];

    reply.clearCookie(OAUTH_STATE_COOKIE_NAME, { path: "/" });

    if (query.error) {
      clearDashboardSession(request, reply);
      return reply.redirect(buildAuthRedirectUrl("Discord authorisation was cancelled."));
    }

    if (!query.code || !query.state || !cookieState || query.state !== cookieState) {
      clearDashboardSession(request, reply);
      return reply.redirect(buildAuthRedirectUrl("Discord login could not be verified. Please try again."));
    }

    const redirectUri = buildDiscordRedirectUri(request);
    const secureCookies = shouldUseSecureCookies(request);

    try {
      const { identity, guilds } = await params.discordOAuthClient.exchangeCode({
        code: query.code,
        redirectUri,
      });

      const userGuildIds = guilds.map((guild) => guild.id);
      const accessibleGuilds = await resolveAccessibleGuilds(userGuildIds, identity.id);
      if (accessibleGuilds.length === 0) {
        clearDashboardSession(request, reply);
        return reply.redirect(
          buildAuthRedirectUrl(
            "You aren't a member of any Discord server where this bot is installed. Ask an admin to invite the bot, or join a configured server first.",
          ),
        );
      }

      let activeGuildId: string | null = null;
      if (accessibleGuilds.length === 1) {
        const candidateGuildId = accessibleGuilds[0]!.guildId;
        // Verify the bot can see the user as a member of that guild before
        // auto-selecting. A null result is a definitive "not a member" — clear any
        // existing session and surface auth_error. A thrown error is transient
        // (e.g. Discord outage) — fall through to the outer catch which keeps the
        // existing session intact and shows a generic retry message.
        const member = await params.botRuntime?.getDashboardMember(candidateGuildId, identity.id);
        if (member === null) {
          clearDashboardSession(request, reply);
          return reply.redirect(
            buildAuthRedirectUrl("Join the configured Discord server before signing in."),
          );
        }
        activeGuildId = candidateGuildId;
      }

      const sessionId = createDashboardSession({
        userId: identity.id,
        username: identity.username,
        displayName: identity.globalName ?? identity.username,
        avatarUrl: identity.avatarUrl,
        userGuildIds,
        activeGuildId,
      });
      reply.setCookie(SESSION_COOKIE_NAME, sessionId, {
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: secureCookies,
        maxAge: SESSION_TTL_MS / 1000,
      });

      return reply.redirect(buildAuthRedirectUrl());
    } catch (error) {
      request.log?.warn?.(error);
      return reply.redirect(buildAuthRedirectUrl("Discord login failed. Please try again."));
    }
  });

  app.post("/api/auth/logout", async (request, reply) => {
    clearDashboardSession(request, reply);
    return { authenticated: false };
  });

  app.get("/api/auth/session", async (request, reply) => {
    const sessionId = request.cookies[SESSION_COOKIE_NAME];
    const stored = getSessionRecord(sessionId);
    const discordApplicationId = params.env.DISCORD_APPLICATION_ID ?? null;

    if (params.env.NODE_ENV === "test") {
      const headerToken = typeof request.headers["x-admin-token"] === "string" ? request.headers["x-admin-token"] : undefined;
      if (headerToken && params.env.ADMIN_TOKEN && headerToken === params.env.ADMIN_TOKEN) {
        try {
          const session = await resolveDashboardSession(request);
          return {
            authenticated: true,
            user: session,
            availableGuilds: params.env.GUILD_ID
              ? [{ guildId: params.env.GUILD_ID, name: "test", iconUrl: null }]
              : [],
            discordApplicationId,
          };
        } catch (error) {
          if (error instanceof AppError) {
            return { authenticated: false };
          }
          throw error;
        }
      }
    }

    if (!stored) {
      return { authenticated: false };
    }

    const availableGuilds = await resolveAccessibleGuilds(stored.userGuildIds, stored.userId);
    if (availableGuilds.length === 0) {
      clearDashboardSession(request, reply);
      return { authenticated: false };
    }

    // If the previously selected guild is no longer accessible (e.g. bot was removed from it),
    // clear the selection so the dashboard falls back to the picker instead of trying to
    // resolve a stale guild and surfacing a 503.
    const accessibleGuildIds = new Set(availableGuilds.map((guild) => guild.guildId));
    if (stored.activeGuildId && !accessibleGuildIds.has(stored.activeGuildId)) {
      touchSession(sessionId!, { activeGuildId: null });
    }

    // Auto-select if exactly one guild matches and none is selected.
    const refreshed = getSessionRecord(sessionId);
    if (refreshed && !refreshed.activeGuildId && availableGuilds.length === 1) {
      touchSession(sessionId!, { activeGuildId: availableGuilds[0]!.guildId });
    }

    const current = getSessionRecord(sessionId);
    if (current?.activeGuildId) {
      try {
        const session = await resolveDashboardSession(request);
        return {
          authenticated: true,
          user: session,
          availableGuilds,
          discordApplicationId,
        };
      } catch (error) {
        if (error instanceof AppError && (error.statusCode === 401 || error.statusCode === 403)) {
          clearDashboardSession(request, reply);
          return { authenticated: false };
        }
        throw error;
      }
    }

    return {
      authenticated: true,
      user: {
        userId: stored.userId,
        username: stored.username ?? "",
        displayName: stored.displayName ?? stored.username ?? "",
        avatarUrl: stored.avatarUrl,
        activeGuildId: null,
      },
      availableGuilds,
      discordApplicationId,
    };
  });

  const guildSelectSchema = z.object({
    guildId: z.string().min(1),
  });

  app.get("/api/guilds", async (request, reply) => {
    const sessionId = request.cookies[SESSION_COOKIE_NAME];
    const stored = getSessionRecord(sessionId);
    if (!stored) {
      throw new AppError("Unauthorized", 401);
    }

    const guilds = await resolveAccessibleGuilds(stored.userGuildIds, stored.userId);
    return { guilds, activeGuildId: stored.activeGuildId };
  });

  app.post("/api/guilds/select", async (request, reply) => {
    const sessionId = request.cookies[SESSION_COOKIE_NAME];
    const stored = getSessionRecord(sessionId);
    if (!stored) {
      throw new AppError("Unauthorized", 401);
    }

    const payload = guildSelectSchema.parse(request.body);
    const accessible = await resolveAccessibleGuilds(stored.userGuildIds, stored.userId);
    if (!accessible.some((guild) => guild.guildId === payload.guildId)) {
      throw new AppError("You don't have access to that server.", 403);
    }

    touchSession(sessionId!, { activeGuildId: payload.guildId });
    return { activeGuildId: payload.guildId };
  });

  app.post("/api/guilds/leave", async (request, reply) => {
    const sessionId = request.cookies[SESSION_COOKIE_NAME];
    const stored = getSessionRecord(sessionId);
    if (!stored) {
      return { activeGuildId: null };
    }

    touchSession(sessionId!, { activeGuildId: null });
    return { activeGuildId: null };
  });

  app.get("/api/bootstrap", { preHandler: requireDashboardMember }, async (request) => {
    const session = sessionFor(request);
    const canManageAdminPages = session.canManageSettings || session.canManageGroups;
    const canManageMentorPages = session.canManageShop || session.canManageAssignments;

    const [settings, leaderboard, capabilities, groups, shopItems, listings, ledger, roles, channels, members, assignments, participants, submissions, reactionRules] =
      await Promise.all([
        services.configService.getOrCreate(guildIdOf(request)),
        services.economyService.getLeaderboard(guildIdOf(request)),
        canManageAdminPages ? services.roleCapabilityService.list(guildIdOf(request)) : Promise.resolve([]),
        canManageAdminPages ? services.groupService.list(guildIdOf(request), { includeInactive: true }) : Promise.resolve([]),
        canManageMentorPages ? services.shopService.list(guildIdOf(request)) : Promise.resolve([]),
        canManageAdminPages ? services.listingService.list(guildIdOf(request)) : Promise.resolve([]),
        canManageAdminPages ? services.economyService.getLedger(guildIdOf(request), 26) : Promise.resolve([]),
        canManageAdminPages || canManageMentorPages
          ? params.botRuntime?.getRoles(guildIdOf(request)) ?? []
          : Promise.resolve([]),
        canManageAdminPages ? params.botRuntime?.getTextChannels(guildIdOf(request)) ?? [] : Promise.resolve([]),
        canManageMentorPages ? params.botRuntime?.getMembers(guildIdOf(request)) ?? [] : Promise.resolve([]),
        canManageMentorPages ? services.assignmentService.list(guildIdOf(request)) : Promise.resolve([]),
        canManageAdminPages || canManageMentorPages
          ? services.participantService.list(guildIdOf(request))
          : Promise.resolve([]),
        canManageMentorPages ? services.submissionService.list(guildIdOf(request)) : Promise.resolve([]),
        canManageAdminPages ? services.reactionRewardService.list(guildIdOf(request)) : Promise.resolve([]),
      ]);

    // A guild counts as "fresh" while the admin still has nothing meaningful
    // set up: GuildConfig was only auto-created (updatedAt ≈ createdAt), no
    // groups exist, and no role capabilities have been configured. Any one of
    // those flips signals the wizard should stay hidden.
    const configTouchedMs = settings.updatedAt.getTime() - settings.createdAt.getTime();
    const isFreshInstall =
      canManageAdminPages && configTouchedMs < 1000 && groups.length === 0 && capabilities.length === 0;

    return {
      settings: serialiseSettings(settings),
      capabilities: capabilities.map((capability) => ({
        ...capability,
        maxAward: capability.maxAward ? decimalToNumber(capability.maxAward) : null,
        actionCooldownSeconds: capability.actionCooldownSeconds,
      })),
      groups: groups.map((group) => serialiseGroup(group)),
      shopItems: shopItems.map((item) => ({
        ...item,
        cost: decimalToNumber(item.cost),
      })),
      listings,
      leaderboard: leaderboard.map((entry) => serialiseLeaderboardEntry(entry)),
      ledger: ledger.map((entry) => serialiseLedgerEntry(entry)),
      discord: {
        roles,
        channels,
        members,
      },
      assignments,
      participants,
      submissions,
      reactionRules: reactionRules.map((rule) => ({
        ...rule,
        createdAt: rule.createdAt.toISOString(),
        updatedAt: rule.updatedAt.toISOString(),
      })),
      setup: {
        isFreshInstall,
        presets: listSetupPresets().map((preset) => ({
          key: preset.key,
          label: preset.label,
          description: preset.description,
          staffTiers: preset.staffTiers.map((tier) => ({
            key: tier.key,
            label: tier.label,
            description: tier.description,
            grantsMentorDashboard: tier.grantsMentorDashboard,
          })),
        })),
      },
    };
  });

  app.get("/api/settings", { preHandler: requireAdmin }, async (request) => {
    const settings = await services.configService.getOrCreate(guildIdOf(request));
    return serialiseSettings(settings);
  });

  app.put("/api/settings", { preHandler: requireAdmin }, async (request) => {
    const input = settingsSchema.parse(request.body);
    // Discord channel IDs are global: a guild-scoped settings row alone does not
    // stop the bot posting into another guild through a configured ID. Only
    // newly chosen channels are checked, so a channel deleted in Discord does
    // not block saving unrelated settings.
    const current = await services.configService.getOrCreate(guildIdOf(request));
    const channelIdsOf = (settings: Record<string, unknown>) =>
      Object.entries(settings)
        .filter(([key]) => /ChannelIds?$/.test(key))
        .flatMap(([, value]) => (typeof value === "string" ? [value] : Array.isArray(value) ? (value as string[]) : []));
    const currentChannelIds = new Set(channelIdsOf(current));
    const newChannelIds = channelIdsOf(input).filter((id) => !currentChannelIds.has(id));
    if (newChannelIds.length) {
      if (!params.botRuntime) throw new AppError("Live Discord channel verification is unavailable.", 503);
      const allowed = new Set((await params.botRuntime.getTextChannels(guildIdOf(request))).map((channel) => channel.id));
      if (newChannelIds.some((id) => !allowed.has(id))) {
        throw new AppError("A configured channel is not a text channel in this guild.", 404);
      }
    }
    const settings = await services.configService.update(guildIdOf(request), input);
    return serialiseSettings(settings);
  });

  app.get("/api/capabilities", { preHandler: requireAdmin }, async (request) => {
    const capabilities = await services.roleCapabilityService.list(guildIdOf(request));
    return capabilities.map((capability) => ({
      ...capability,
      maxAward: capability.maxAward ? decimalToNumber(capability.maxAward) : null,
      actionCooldownSeconds: capability.actionCooldownSeconds,
    }));
  });

  app.put("/api/capabilities", { preHandler: requireAdmin }, async (request) => {
    const payload = z.array(roleCapabilitySchema).parse(request.body);
    const capabilities = await services.roleCapabilityService.replaceAll(guildIdOf(request), payload);
    return capabilities.map((capability) => ({
      ...capability,
      maxAward: capability.maxAward ? decimalToNumber(capability.maxAward) : null,
      actionCooldownSeconds: capability.actionCooldownSeconds,
    }));
  });

  app.get("/api/groups", { preHandler: requireAdmin }, async (request) => {
    const groups = await services.groupService.list(guildIdOf(request), { includeInactive: true });
    return groups.map((group) => serialiseGroup(group));
  });

  app.post("/api/groups", { preHandler: requireAdmin }, async (request) => {
    const group = await services.groupService.upsert(guildIdOf(request), groupSchema.parse(request.body));
    return group;
  });

  app.get("/api/groups/suggestions", { preHandler: requireAdmin }, async (request) => {
    if (!params.botRuntime) {
      throw new AppError("Discord bot runtime is not connected.", 503);
    }
    const snapshot = await params.botRuntime.getRoleMembership(guildIdOf(request));
    if (!snapshot) {
      request.log.warn({ guildId: guildIdOf(request) }, "Could not load Discord guild members for group suggestions");
      return {
        totalHumanMembers: 0,
        evaluatedRoleCount: 0,
        primary: null,
        alternatives: [],
        inspectionWarning: "Could not inspect the Discord roster. Try again later or set group roles manually.",
      };
    }
    const result = suggestGroupRoles(snapshot);
    const nameByRoleId = new Map(snapshot.roles.map((role) => [role.id, role.name] as const));
    const decorate = (suggestion: typeof result.primary) =>
      suggestion
        ? {
            ...suggestion,
            roles: suggestion.roleIds.map((roleId) => ({
              id: roleId,
              name: nameByRoleId.get(roleId) ?? roleId,
            })),
          }
        : null;
    return {
      totalHumanMembers: result.totalHumanMembers,
      evaluatedRoleCount: result.evaluatedRoleCount,
      primary: decorate(result.primary),
      alternatives: result.alternatives.map((alt) => decorate(alt)).filter(Boolean),
    };
  });

  const applyPresetSchema = z.object({
    key: z.enum(["classroom", "community"]),
    staffRoles: z.record(z.string().min(1), z.string().min(1)).optional(),
  });

  app.post("/api/setup/apply-preset", { preHandler: requireAdmin }, async (request) => {
    const guildId = guildIdOf(request);
    const input = applyPresetSchema.parse(request.body);
    const preset = SETUP_PRESETS[input.key as SetupPresetKey];
    const requestedAssignments = Object.entries(input.staffRoles ?? {}).filter(
      ([, roleId]) => roleId.trim().length > 0,
    );

    const seenRoleIds = new Set<string>();
    for (const [, roleId] of requestedAssignments) {
      if (seenRoleIds.has(roleId)) {
        throw new AppError("Each Discord role can only be mapped to one staff tier.", 400);
      }
      seenRoleIds.add(roleId);
    }

    const tierByKey = new Map<string, (typeof preset.staffTiers)[number]>(
      preset.staffTiers.map((tier) => [tier.key, tier]),
    );
    const assignments: Array<{ tier: (typeof preset.staffTiers)[number]; roleId: string }> = [];
    for (const [tierKey, roleId] of requestedAssignments) {
      const tier = tierByKey.get(tierKey);
      if (!tier) {
        throw new AppError(`Unknown staff tier '${tierKey}' for the ${preset.label} preset.`, 400);
      }
      assignments.push({ tier, roleId });
    }

    let roleNameById = new Map<string, string>();
    if (assignments.length > 0) {
      if (!params.botRuntime) {
        throw new AppError("Discord bot runtime is not connected.", 503);
      }
      const roles = await params.botRuntime.getRoles(guildId);
      roleNameById = new Map(roles.map((role) => [role.id, role.name] as const));
      for (const { roleId } of assignments) {
        if (!roleNameById.has(roleId)) {
          throw new AppError(`Role ${roleId} is not in this guild.`, 400);
        }
      }
    }

    const existingConfig = await services.configService.getOrCreate(guildId);
    const mergedMentorRoleIds = new Set(existingConfig.mentorRoleIds);
    for (const { tier, roleId } of assignments) {
      if (tier.grantsMentorDashboard) {
        mergedMentorRoleIds.add(roleId);
      }
    }

    const settings = await services.configService.update(guildId, {
      ...preset.settings,
      mentorRoleIds: Array.from(mergedMentorRoleIds),
    });

    if (assignments.length > 0) {
      const existing = await services.roleCapabilityService.list(guildId);
      const merged = new Map(existing.map((capability) => [capability.roleId, { ...capability }]));
      for (const { tier, roleId } of assignments) {
        const roleName = roleNameById.get(roleId) ?? roleId;
        const prior = merged.get(roleId);
        merged.set(roleId, {
          ...(prior ?? {
            id: "",
            guildId,
            roleId,
            roleName,
            createdAt: new Date(),
            updatedAt: new Date(),
          }),
          roleName,
          canManageDashboard: tier.capability.canManageDashboard,
          canAward: tier.capability.canAward,
          maxAward: tier.capability.maxAward === null ? null : decimal(tier.capability.maxAward),
          actionCooldownSeconds: tier.capability.actionCooldownSeconds,
          canDeduct: tier.capability.canDeduct,
          canMultiAward: tier.capability.canMultiAward,
          canSell: tier.capability.canSell,
          canReceiveAwards: tier.capability.canReceiveAwards,
          isGroupRole: tier.capability.isGroupRole,
          riggedBetWinChance: tier.capability.riggedBetWinChance,
        });
      }

      const payload = Array.from(merged.values()).map((capability) => ({
        roleId: capability.roleId,
        roleName: capability.roleName,
        canManageDashboard: capability.canManageDashboard,
        canAward: capability.canAward,
        maxAward: capability.maxAward ? decimalToNumber(capability.maxAward) : null,
        actionCooldownSeconds: capability.actionCooldownSeconds ?? null,
        canDeduct: capability.canDeduct,
        canMultiAward: capability.canMultiAward,
        canSell: capability.canSell,
        canReceiveAwards: capability.canReceiveAwards,
        isGroupRole: capability.isGroupRole,
        riggedBetWinChance: capability.riggedBetWinChance ?? null,
      }));

      await services.roleCapabilityService.replaceAll(guildId, payload);
    }

    return { settings: serialiseSettings(settings) };
  });

  const applySuggestionSchema = z.object({
    roleIds: z.array(z.string().min(1)).min(2).max(64),
  });

  app.post("/api/groups/apply-suggestion", { preHandler: requireAdmin }, async (request) => {
    if (!params.botRuntime) {
      throw new AppError("Discord bot runtime is not connected.", 503);
    }
    const guildId = guildIdOf(request);
    const input = applySuggestionSchema.parse(request.body);
    const snapshot = await params.botRuntime.getRoleMembership(guildId);
    if (!snapshot) {
      throw new AppError("Could not load guild roles from Discord.", 503);
    }
    const rolesById = new Map(snapshot.roles.map((role) => [role.id, role] as const));
    const targeted = input.roleIds.map((roleId) => {
      const role = rolesById.get(roleId);
      if (!role) {
        throw new AppError(`Role ${roleId} is not in this guild.`, 400);
      }
      return role;
    });

    const existing = await services.roleCapabilityService.list(guildId);
    const existingByRoleId = new Map(existing.map((capability) => [capability.roleId, capability] as const));
    const merged = new Map(existing.map((capability) => [capability.roleId, { ...capability }]));
    for (const role of targeted) {
      const prior = existingByRoleId.get(role.id);
      merged.set(role.id, {
        ...(prior ?? {
          id: "",
          guildId,
          roleId: role.id,
          roleName: role.name,
          canManageDashboard: false,
          canAward: false,
          maxAward: null,
          actionCooldownSeconds: null,
          canDeduct: false,
          canMultiAward: false,
          canSell: false,
          riggedBetWinChance: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
        roleName: role.name,
        canReceiveAwards: true,
        isGroupRole: true,
      });
    }

    const payload = Array.from(merged.values()).map((capability) => ({
      roleId: capability.roleId,
      roleName: capability.roleName,
      canManageDashboard: capability.canManageDashboard,
      canAward: capability.canAward,
      maxAward: capability.maxAward ? decimalToNumber(capability.maxAward) : null,
      actionCooldownSeconds: capability.actionCooldownSeconds ?? null,
      canDeduct: capability.canDeduct,
      canMultiAward: capability.canMultiAward,
      canSell: capability.canSell,
      canReceiveAwards: capability.canReceiveAwards,
      isGroupRole: capability.isGroupRole,
      riggedBetWinChance: capability.riggedBetWinChance ?? null,
    }));

    await services.roleCapabilityService.replaceAll(guildId, payload);
    const groups = await services.groupService.list(guildId, { includeInactive: true });
    return { groups: groups.map((group) => serialiseGroup(group)) };
  });

  const serialiseReactionRule = (
    rule: Awaited<ReturnType<AppServices["reactionRewardService"]["list"]>>[number],
  ) => ({
    ...rule,
    createdAt: rule.createdAt.toISOString(),
    updatedAt: rule.updatedAt.toISOString(),
  });

  app.get("/api/reaction-rules", { preHandler: requireAdmin }, async (request) => {
    const rules = await services.reactionRewardService.list(guildIdOf(request));
    return rules.map(serialiseReactionRule);
  });

  app.post("/api/reaction-rules", { preHandler: requireAdmin }, async (request) => {
    const session = sessionFor(request);
    const input = reactionRewardRuleSchema.parse(request.body);
    const rule = await services.reactionRewardService.create({
      guildId: guildIdOf(request),
      actorUserId: session.userId,
      actorUsername: session.username,
      input,
    });
    return serialiseReactionRule(rule);
  });

  app.put("/api/reaction-rules/:id", { preHandler: requireAdmin }, async (request) => {
    const session = sessionFor(request);
    const { id } = request.params as { id: string };
    const input = reactionRewardRuleSchema.parse(request.body);
    const rule = await services.reactionRewardService.update({
      guildId: guildIdOf(request),
      actorUserId: session.userId,
      actorUsername: session.username,
      id,
      input,
    });
    return serialiseReactionRule(rule);
  });

  app.delete("/api/reaction-rules/:id", { preHandler: requireAdmin }, async (request, reply) => {
    const session = sessionFor(request);
    const { id } = request.params as { id: string };
    await services.reactionRewardService.remove({
      guildId: guildIdOf(request),
      actorUserId: session.userId,
      actorUsername: session.username,
      id,
    });
    reply.status(204).send();
  });

  app.get("/api/leaderboard", { preHandler: requireDashboardMember }, async (request) => {
    const leaderboard = await services.economyService.getLeaderboard(guildIdOf(request));
    return leaderboard.map((entry) => serialiseLeaderboardEntry(entry));
  });

  app.get("/api/ledger", { preHandler: requireAdmin }, async (request) => {
    const query = z
      .object({
        limit: z.coerce.number().int().positive().max(100).default(25),
        offset: z.coerce.number().int().nonnegative().default(0),
        cursor: z.string().min(1).optional(),
      })
      .parse(request.query);
    const entries = await services.economyService.getLedger(guildIdOf(request), {
      limit: query.limit + 1,
      offset: query.cursor ? 0 : query.offset,
      cursor: query.cursor,
    });
    const visibleEntries = entries.slice(0, query.limit);
    return {
      entries: visibleEntries.map((entry) => serialiseLedgerEntry(entry)),
      nextCursor: entries.length > query.limit ? visibleEntries.at(-1)?.id ?? null : null,
    };
  });

  app.get("/api/shop-items", { preHandler: requireMentor }, async (request) => {
    const items = await services.shopService.list(guildIdOf(request));
    return items.map((item) => ({
      ...item,
      cost: decimalToNumber(item.cost),
    }));
  });

  app.post("/api/shop-items", { preHandler: requireMentor }, async (request) => {
    const item = await services.shopService.upsert(guildIdOf(request), shopItemSchema.parse(request.body));
    return {
      ...item,
      cost: decimalToNumber(item.cost),
    };
  });

  app.delete("/api/shop-items/:id", { preHandler: requireMentor }, async (request, reply) => {
    const { id } = request.params as { id: string };
    await services.shopService.delete(guildIdOf(request), id);
    reply.status(204).send();
  });

  app.post("/api/shop-items/:id/archive", { preHandler: requireMentor }, async (request) => {
    const { id } = request.params as { id: string };
    const item = await services.shopService.archive(guildIdOf(request), id);
    return {
      ...item,
      cost: decimalToNumber(item.cost),
    };
  });

  app.get("/api/shop-redemptions", { preHandler: requireMentor }, async (request) => {
    const redemptions = await services.shopService.listRedemptions(guildIdOf(request));
    return redemptions.map((redemption) => serialiseShopRedemption(redemption));
  });

  app.post("/api/shop-redemptions/:id/status", { preHandler: requireMentor }, async (request) => {
    const payload = redemptionStatusUpdateSchema.parse(request.body);
    const session = sessionFor(request);
    const { id } = request.params as { id: string };
    const { redemption, changed } = await services.shopService.updateRedemptionStatus({
      guildId: guildIdOf(request),
      redemptionId: id,
      status: payload.status,
      actorUserId: session.userId,
      actorUsername: session.username,
    });

    if (changed && redemption.fulfilmentMessageChannelId && redemption.fulfilmentMessageId) {
      const actor = session.username ?? session.userId;
      const verb = redemption.status === "FULFILLED" ? "Fulfilled" : "Cancelled";
      const refundSuffix = redemption.status === "CANCELED" ? " and refunded" : "";
      await params.botRuntime
        ?.clearRedemptionButtons(
          redemption.fulfilmentMessageChannelId,
          redemption.fulfilmentMessageId,
          `**Status:** ${redemption.status} — ${verb}${refundSuffix} by ${actor} via the dashboard.`,
        )
        .catch(() => {});
    }

    return serialiseShopRedemption(redemption);
  });

  app.get("/api/listings", { preHandler: requireAdmin }, async (request) => services.listingService.list(guildIdOf(request)));

  app.post("/api/listings", { preHandler: requireAdminActor }, async (request) => {
    const payload = listingSchema.parse(request.body);
    const config = await services.configService.getOrCreate(guildIdOf(request));
    // Validate the same snapshot used to post; a concurrent settings write must
    // never switch the channel after verification, including through MCP.
    if (config.listingChannelId) {
      if (!params.botRuntime) throw new AppError("Live Discord channel verification is unavailable.", 503);
      const channels = await params.botRuntime.getTextChannels(guildIdOf(request));
      if (!channels.some((channel) => channel.id === config.listingChannelId)) {
        throw new AppError("A configured channel is not a text channel in this guild.", 404);
      }
    }
    const listingChannelId = config.listingChannelId;

    return services.listingService.create({
      guildId: guildIdOf(request),
      actor: {
        userId: payload.actorUserId,
        username: payload.actorUsername,
        roleIds: payload.actorRoleIds,
      },
      title: payload.title,
      description: payload.description,
      quantity: payload.quantity ?? null,
      channelId: listingChannelId,
      post: listingChannelId
        ? () =>
            params.botRuntime!.postListing(
              guildIdOf(request),
              listingChannelId,
              `New listing from ${payload.actorUsername ?? payload.actorUserId}: **${payload.title}**\n${payload.description}\nQuantity: ${
                payload.quantity ?? "infinite"
              }`,
            )
        : undefined,
      adminAction: adminActorRequests.has(request),
    });
  });

  app.post("/api/actions/award", { preHandler: requireAdminActor }, async (request) => {
    const payload = awardSchema.parse(request.body);
    if (payload.pointsDelta === 0 && payload.currencyDelta === 0) {
      throw new AppError("At least one non-zero points or currency amount is required.", 400);
    }

    if (payload.pointsDelta !== 0 && payload.targetGroupIds.length === 0) {
      throw new AppError("Select at least one group when adjusting points.", 400);
    }

    if (payload.currencyDelta !== 0 && !payload.targetParticipantId) {
      throw new AppError("Select a participant when adjusting currency.", 400);
    }

    const actor = {
      userId: payload.actorUserId,
      username: payload.actorUsername,
      roleIds: payload.actorRoleIds,
    };

    await services.prisma.$transaction(async (tx) => {
      if (payload.pointsDelta !== 0) {
        await services.economyService.awardGroups({
          guildId: guildIdOf(request),
          actor,
          targetGroupIds: payload.targetGroupIds,
          pointsDelta: payload.pointsDelta,
          currencyDelta: 0,
          description: payload.description,
          systemAction: adminActorRequests.has(request),
          executor: tx,
        });
      }

      if (payload.currencyDelta !== 0 && payload.targetParticipantId) {
        await services.participantCurrencyService.awardParticipants({
          guildId: guildIdOf(request),
          actor,
          targetParticipantIds: [payload.targetParticipantId],
          currencyDelta: payload.currencyDelta,
          description: payload.description,
          systemAction: adminActorRequests.has(request),
          executor: tx,
        });
      }
    });

    return {
      ok: true,
      targetGroupIds: payload.targetGroupIds,
      targetParticipantId: payload.targetParticipantId ?? null,
      pointsDelta: payload.pointsDelta,
      currencyDelta: payload.currencyDelta,
    };
  });

  app.post("/api/actions/pay", { preHandler: requireAdminActor }, async (request) => {
    const payload = paySchema.parse(request.body);
    return services.participantCurrencyService.transferCurrency({
      guildId: guildIdOf(request),
      actor: {
        userId: payload.actorUserId,
        username: payload.actorUsername,
        roleIds: payload.actorRoleIds,
      },
      sourceParticipantId: payload.sourceParticipantId,
      targetParticipantId: payload.targetParticipantId,
      amount: payload.amount,
      description: payload.description,
    });
  });

  app.post("/api/actions/donate", { preHandler: requireAdminActor }, async (request) => {
    const payload = donateSchema.parse(request.body);
    const settings = await services.configService.getOrCreate(guildIdOf(request));
    return services.economyService.donateParticipantCurrencyToGroupPoints({
      guildId: guildIdOf(request),
      actor: {
        userId: payload.actorUserId,
        username: payload.actorUsername,
        roleIds: payload.actorRoleIds,
      },
      participantId: payload.sourceParticipantId,
      groupId: payload.groupId,
      amount: payload.amount,
      conversionRate: decimalToNumber(settings.groupPointsPerCurrencyDonation),
      description: payload.description,
    });
  });

  app.post("/api/actions/redeem", { preHandler: requireAdminActor }, async (request) => {
    const payload = redeemSchema.parse(request.body);
    let groupMemberCount: number | undefined;
    if (payload.purchaseMode === "GROUP") {
      const participant = await services.participantService.findById(guildIdOf(request), payload.participantId);
      if (!participant) {
        throw new AppError("Participant not found.", 404);
      }
      if (!participant.groupId) {
        throw new AppError("This participant is not in a group and cannot make group purchases.", 409);
      }

      const group = await services.groupService.findById(guildIdOf(request), participant.groupId);
      if (!group) {
        throw new AppError("Group not found.", 404);
      }

      groupMemberCount = (await params.botRuntime?.getGroupMemberCount(guildIdOf(request), group.roleId)) ?? undefined;
      if (!groupMemberCount || groupMemberCount <= 0) {
        throw new AppError("Live Discord group membership is unavailable for this group purchase.", 503);
      }
    }

    return services.shopService.redeem({
      guildId: guildIdOf(request),
      participantId: payload.participantId,
      shopItemId: payload.shopItemId,
      requestedByUserId: payload.requestedByUserId,
      requestedByUsername: payload.requestedByUsername,
      quantity: payload.quantity,
      purchaseMode: payload.purchaseMode,
      groupMemberCount,
    });
  });

  app.post("/api/actions/approve-group-purchase", { preHandler: requireAdminActor }, async (request) => {
    const payload = approveGroupPurchaseSchema.parse(request.body);
    const redemption = await services.shopService.getRedemption(guildIdOf(request), payload.redemptionId);
    if (!redemption) {
      throw new AppError("Group purchase request not found.", 404);
    }

    let currentGroupMemberCount: number | undefined;
    let currentGroupMemberDiscordUserIds: string[] | undefined;
    if (redemption.purchaseMode === "GROUP") {
      currentGroupMemberCount = (await params.botRuntime?.getGroupMemberCount(guildIdOf(request), redemption.group.roleId)) ?? undefined;
      currentGroupMemberDiscordUserIds = (await params.botRuntime?.getGroupMemberDiscordUserIds(guildIdOf(request), redemption.group.roleId)) ?? undefined;
      if (!currentGroupMemberCount || currentGroupMemberCount <= 0) {
        throw new AppError("Live Discord group membership is unavailable for this group purchase.", 503);
      }
    }

    return services.shopService.approveGroupPurchase({
      guildId: guildIdOf(request),
      redemptionId: payload.redemptionId,
      participantId: payload.participantId,
      approvedByUserId: payload.approvedByUserId,
      approvedByUsername: payload.approvedByUsername,
      currentGroupMemberCount,
      currentGroupMemberDiscordUserIds,
    });
  });

  // --- Economy reset (admin tools) ---

  app.post("/api/admin/economy/reset", { preHandler: requireAdmin }, async (request) => {
    const payload = economyResetSchema.parse(request.body);
    const session = sessionFor(request);
    const actor = { userId: session.userId, username: session.username ?? "admin" };

    if (payload.mode === "reverse-entries-since") {
      const since = new Date(payload.since);
      if (Number.isNaN(since.getTime())) {
        throw new AppError("`since` must be a valid ISO date.", 400);
      }
      return services.economyResetService.reverseEntriesByTypeSince({
        guildId: guildIdOf(request),
        actor,
        participantTypes: payload.participantTypes,
        groupTypes: payload.groupTypes,
        since,
        dryRun: payload.dryRun,
        note: payload.note,
      });
    }

    if (payload.mode === "cap-balances") {
      return services.economyResetService.capBalances({
        guildId: guildIdOf(request),
        actor,
        maxParticipantCurrency: payload.maxParticipantCurrency,
        maxGroupPoints: payload.maxGroupPoints,
        maxGroupCurrency: payload.maxGroupCurrency,
        dryRun: payload.dryRun,
        note: payload.note,
      });
    }

    if (payload.mode === "modulo-balance") {
      return services.economyResetService.moduloBalances({
        guildId: guildIdOf(request),
        actor,
        modulus: payload.modulus,
        applyToParticipantCurrency: payload.applyToParticipantCurrency,
        applyToGroupPoints: payload.applyToGroupPoints,
        applyToGroupCurrency: payload.applyToGroupCurrency,
        dryRun: payload.dryRun,
        note: payload.note,
      });
    }

    if (payload.mode === "rescale-balances") {
      return services.economyResetService.rescaleBalances({
        guildId: guildIdOf(request),
        actor,
        factor: payload.factor,
        applyToParticipantCurrency: payload.applyToParticipantCurrency,
        applyToGroupPoints: payload.applyToGroupPoints,
        applyToGroupCurrency: payload.applyToGroupCurrency,
        dryRun: payload.dryRun,
        note: payload.note,
      });
    }

    return services.economyResetService.setBalances({
      guildId: guildIdOf(request),
      actor,
      targetParticipantCurrency: payload.targetParticipantCurrency,
      targetGroupPoints: payload.targetGroupPoints,
      targetGroupCurrency: payload.targetGroupCurrency,
      dryRun: payload.dryRun,
      note: payload.note,
    });
  });

  // --- Sanctions (admin tools) ---

  app.get("/api/sanctions", { preHandler: requireAdmin }, async (request) => {
    return services.sanctionService.listForGuild(guildIdOf(request));
  });

  app.get(
    "/api/participants/:id/sanctions",
    { preHandler: requireAdmin },
    async (request) => {
      const { id } = request.params as { id: string };
      return services.sanctionService.listForParticipant(guildIdOf(request), id);
    },
  );

  app.post(
    "/api/participants/:id/sanctions",
    { preHandler: requireAdmin },
    async (request) => {
      const { id } = request.params as { id: string };
      const payload = sanctionApplySchema.parse(request.body);
      const session = sessionFor(request);
      return services.sanctionService.apply({
        guildId: guildIdOf(request),
        participantId: id,
        flag: payload.flag,
        reason: payload.reason ?? null,
        expiresAt: payload.expiresAt ? new Date(payload.expiresAt) : null,
        actor: { userId: session.userId, username: session.username ?? "admin" },
      });
    },
  );

  app.post("/api/sanctions/:id/revoke", { preHandler: requireAdmin }, async (request) => {
    const { id } = request.params as { id: string };
    const session = sessionFor(request);
    return services.sanctionService.revoke({
      guildId: guildIdOf(request),
      sanctionId: id,
      actor: { userId: session.userId, username: session.username ?? "admin" },
    });
  });

  // --- Participants ---

  app.get("/api/participants", { preHandler: requireAdmin }, async (request) => {
    return services.participantService.list(guildIdOf(request));
  });

  app.post("/api/participants", { preHandler: requireAdmin }, async (request) => {
    const payload = participantRegisterSchema.parse(request.body);
    return services.participantService.register({
      guildId: guildIdOf(request),
      ...payload,
    });
  });

  app.delete("/api/participants/:id", { preHandler: requireAdmin }, async (request) => {
    const { id } = request.params as { id: string };
    return services.participantService.delete(guildIdOf(request), id);
  });

  // --- Assignments ---

  app.get("/api/assignments", { preHandler: requireMentor }, async (request) => {
    return services.assignmentService.list(guildIdOf(request));
  });

  app.post("/api/assignments", { preHandler: requireMentor }, async (request) => {
    const payload = assignmentSchema.parse(request.body);
    return services.assignmentService.upsert(guildIdOf(request), payload);
  });

  // --- Submissions ---

  app.get("/api/submissions", { preHandler: requireMentor }, async (request) => {
    const query = request.query as { assignmentId?: string; status?: string; participantId?: string };
    const status = query.status as "PENDING" | "APPROVED" | "OUTSTANDING" | "REJECTED" | undefined;
    return services.submissionService.list(guildIdOf(request), {
      assignmentId: query.assignmentId,
      status,
      participantId: query.participantId,
    });
  });

  app.post("/api/submissions/:id/review", { preHandler: requireMentor }, async (request) => {
    const { id } = request.params as { id: string };
    const payload = submissionReviewSchema.parse(request.body);
    const session = sessionFor(request);
    return services.submissionService.review({
      guildId: guildIdOf(request),
      submissionId: id,
      status: payload.status,
      reviewNote: payload.reviewNote,
      reviewedByUserId: session.userId,
      reviewedByUsername: session.username,
    });
  });

  app.get("/api/submissions/completion", { preHandler: requireMentor }, async (request) => {
    return services.submissionService.getCompletionSummary(guildIdOf(request));
  });

  // --- Image upload (for submissions via the dashboard) ---

  app.post("/api/upload/image", { preHandler: requireAdmin }, async (request) => {
    if (!params.storageService?.isConfigured) {
      throw new AppError("Image storage is not configured. Set R2 environment variables.", 503);
    }

    const file = await request.file();
    if (!file) {
      throw new AppError("No file uploaded.", 400);
    }

    if (!file.mimetype.startsWith("image/")) {
      throw new AppError("Only image files are accepted.", 400);
    }

    const buffer = await file.toBuffer();
    const result = await params.storageService.upload({
      buffer,
      contentType: file.mimetype,
      folder: `submissions/${guildIdOf(request)}`,
      originalFilename: file.filename,
    });

    return result;
  });

  // MCP uses the same schemas, routes and services as the dashboard. No arbitrary
  // URL/method or caller-selected actor is accepted by this gateway.
  const mcpImageSchema = z.object({
    contentType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
    base64: z.string().min(4).max(6_990_508).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
  }).strict();
  const mcpOperations: Array<{
    name: string;
    description: string;
    method: "GET" | "POST" | "PUT" | "DELETE";
    path: string;
    input?: z.ZodTypeAny;
    query?: z.ZodTypeAny;
  }> = [
    { name: "get_bootstrap", description: "Read guild configuration, Discord roles/channels/members and dashboard data.", method: "GET", path: "/api/bootstrap" },
    { name: "get_leaderboard", description: "Read group points rankings.", method: "GET", path: "/api/leaderboard" },
    { name: "get_settings", description: "Read guild economy and channel configuration.", method: "GET", path: "/api/settings" },
    { name: "update_settings", description: "Replace guild settings. Read current settings first and include unchanged required fields.", method: "PUT", path: "/api/settings", input: settingsSchema },
    { name: "list_capabilities", description: "Read configured Discord role powers.", method: "GET", path: "/api/capabilities" },
    { name: "replace_capabilities", description: "Replace ALL role capability rows, including dashboard access. Omitted roles lose configured powers. Can revoke your own access.", method: "PUT", path: "/api/capabilities", input: z.array(roleCapabilitySchema) },
    { name: "list_groups", description: "Read groups, aliases, roles and balances, including inactive groups.", method: "GET", path: "/api/groups" },
    { name: "upsert_group", description: "Create or update a group; set active=false to deactivate it.", method: "POST", path: "/api/groups", input: groupSchema },
    { name: "suggest_groups", description: "Inspect live Discord membership and suggest group role mappings.", method: "GET", path: "/api/groups/suggestions" },
    { name: "apply_group_suggestion", description: "Map selected Discord roles as earning groups.", method: "POST", path: "/api/groups/apply-suggestion", input: applySuggestionSchema },
    { name: "apply_setup_preset", description: "Apply a setup preset and optional staff role mappings.", method: "POST", path: "/api/setup/apply-preset", input: applyPresetSchema },
    { name: "get_ledger", description: "Read append-only group ledger history. Use nextCursor for the next page.", method: "GET", path: "/api/ledger", query: z.object({ limit: z.number().int().min(1).max(100).default(25), cursor: z.string().min(1).optional(), offset: z.number().int().nonnegative().optional() }) },
    { name: "list_shop_items", description: "Read shop items, prices, stock and fulfilment settings.", method: "GET", path: "/api/shop-items" },
    { name: "upsert_shop_item", description: "Create or replace a shop item. Read existing item first to preserve optional fulfilment/owner fields. Catalogue currently uses GROUP audience.", method: "POST", path: "/api/shop-items", input: shopItemSchema },
    { name: "delete_shop_item", description: "Delete a shop item. Items with redemption history must be archived instead.", method: "DELETE", path: "/api/shop-items/:id" },
    { name: "archive_shop_item", description: "Disable a shop item, preserving purchase history.", method: "POST", path: "/api/shop-items/:id/archive" },
    { name: "list_shop_redemptions", description: "Read purchase requests, approvals and fulfilment status. Contains participant data.", method: "GET", path: "/api/shop-redemptions" },
    { name: "update_redemption_status", description: "Fulfil or cancel a purchase; cancellation refunds through existing ledger paths.", method: "POST", path: "/api/shop-redemptions/:id/status", input: redemptionStatusUpdateSchema },
    { name: "list_listings", description: "Read marketplace listings.", method: "GET", path: "/api/listings" },
    { name: "create_listing", description: "Create a marketplace listing and post to its configured Discord channel.", method: "POST", path: "/api/listings", input: listingSchema.omit({ actorUserId: true, actorUsername: true, actorRoleIds: true }).strict() },
    { name: "adjust_balances", description: "Award/deduct group points and/or participant currency atomically. Administrator authority overrides staff award powers/limits; recipient eligibility still applies. Actor is the signed-in administrator.", method: "POST", path: "/api/actions/award", input: awardSchema.omit({ actorUserId: true, actorUsername: true, actorRoleIds: true }).strict() },
    { name: "transfer_currency", description: "Move spendable currency between participants as administrator. Existing balance and guild checks apply.", method: "POST", path: "/api/actions/pay", input: paySchema.omit({ actorUserId: true, actorUsername: true, actorRoleIds: true }).strict() },
    { name: "donate_currency", description: "Convert participant currency to their group's points using configured donation rate.", method: "POST", path: "/api/actions/donate", input: donateSchema.omit({ actorUserId: true, actorUsername: true, actorRoleIds: true }).strict() },
    { name: "redeem_shop_item", description: "Purchase on behalf of a participant. GROUP requests record that participant's approval; reaching the live membership threshold completes approval and charges group points.", method: "POST", path: "/api/actions/redeem", input: redeemSchema.omit({ requestedByUserId: true, requestedByUsername: true }).strict() },
    { name: "approve_group_purchase", description: "Record approval on the chosen participant's behalf, without their own consent. An administrator can approve for multiple members and complete approval, charging group points when the live membership threshold is reached. Audit actor remains the administrator.", method: "POST", path: "/api/actions/approve-group-purchase", input: approveGroupPurchaseSchema.omit({ approvedByUserId: true, approvedByUsername: true }).strict() },
    { name: "reset_economy", description: "DESTRUCTIVE: reverse entries, cap, set, modulo or rescale balances. Use dryRun=true to preview, then explicitly dryRun=false to apply. Corrections append ledger entries, not edits to history.", method: "POST", path: "/api/admin/economy/reset", input: economyResetSchema },
    { name: "list_sanctions", description: "Read guild participant sanctions.", method: "GET", path: "/api/sanctions" },
    { name: "list_participant_sanctions", description: "Read sanctions for one participant.", method: "GET", path: "/api/participants/:id/sanctions" },
    { name: "apply_sanction", description: "Apply a participant restriction, optionally expiring.", method: "POST", path: "/api/participants/:id/sanctions", input: sanctionApplySchema },
    { name: "revoke_sanction", description: "Revoke a participant restriction.", method: "POST", path: "/api/sanctions/:id/revoke" },
    { name: "list_participants", description: "Read Discord-linked participant records and wallets. Contains personal metadata.", method: "GET", path: "/api/participants" },
    { name: "register_participant", description: "Register a Discord-linked participant in a group. Duplicate registrations are rejected.", method: "POST", path: "/api/participants", input: participantRegisterSchema },
    { name: "delete_participant", description: "DESTRUCTIVE: delete a participant and cascaded wallet splits, submissions, approvals and sanctions. This is NOT an append-only balance correction; use reset_economy to correct balances instead.", method: "DELETE", path: "/api/participants/:id" },
    { name: "list_assignments", description: "Read assignments and rewards.", method: "GET", path: "/api/assignments" },
    { name: "upsert_assignment", description: "Create/update an assignment, reward configuration and deadline; active=false deactivates it.", method: "POST", path: "/api/assignments", input: assignmentSchema },
    { name: "list_submissions", description: "Read participant submissions, optionally filtered.", method: "GET", path: "/api/submissions", query: z.object({ assignmentId: z.string().min(1).optional(), participantId: z.string().min(1).optional(), status: z.enum(["PENDING", "APPROVED", "OUTSTANDING", "REJECTED"]).optional() }) },
    { name: "review_submission", description: "Approve, mark outstanding or reject a submission. Approval/outstanding may credit points and currency.", method: "POST", path: "/api/submissions/:id/review", input: submissionReviewSchema },
    { name: "get_submission_completion", description: "Read assignment completion summary.", method: "GET", path: "/api/submissions/completion" },
    { name: "list_reaction_rules", description: "Read configured reaction reward automation.", method: "GET", path: "/api/reaction-rules" },
    { name: "create_reaction_rule", description: "Create reaction-driven points/currency reward automation.", method: "POST", path: "/api/reaction-rules", input: reactionRewardRuleSchema },
    { name: "update_reaction_rule", description: "Update a reaction reward rule.", method: "PUT", path: "/api/reaction-rules/:id", input: reactionRewardRuleSchema },
    { name: "delete_reaction_rule", description: "Delete a reaction reward rule, stopping its automation.", method: "DELETE", path: "/api/reaction-rules/:id" },
    { name: "upload_image", description: "Upload a PNG/JPEG/WebP/GIF image as base64 (maximum 5 MiB decoded). Requires configured object storage. Returns its public URL; does not create a submission.", method: "POST", path: "/api/upload/image", input: mcpImageSchema },
  ];
  const mcpTools = mcpOperations.map((operation) => ({
    ...operation,
    schema: z.object({
      ...(operation.path.includes(":id") ? { id: z.string().min(1) } : {}),
      ...(operation.input ? { input: operation.input } : {}),
      ...(operation.query ? { query: operation.query.optional() } : {}),
    }).strict(),
  }));
  const requireMcpAdmin = async (request: FastifyRequest) => {
    if (!request.headers["x-points-accelerator-guild-id"]) {
      throw new AppError("MCP requests require an expected guild ID.", 400);
    }
    await requireAdmin(request);
  };
  app.get("/api/mcp/tools", { preHandler: requireMcpAdmin }, async () => ({
    tools: mcpTools.map((tool) => ({
      name: tool.name,
      description: `Administrator only. ${tool.description}`,
      inputSchema: zodToJsonSchema(tool.schema, { $refStrategy: "none" }),
      annotations: { readOnlyHint: tool.method === "GET", destructiveHint: tool.method !== "GET", openWorldHint: true },
    })),
  }));
  app.post("/api/mcp/call", { preHandler: requireMcpAdmin, bodyLimit: 8 * 1024 * 1024 }, async (request, reply) => {
    const payload = z.object({ name: z.string(), arguments: z.record(z.unknown()) }).strict().parse(request.body);
    const tool = mcpTools.find((candidate) => candidate.name === payload.name);
    if (!tool) throw new AppError("Unknown MCP tool.", 400);
    const args = tool.schema.parse(payload.arguments) as { id?: string; input?: unknown; query?: Record<string, unknown> };
    const session = sessionFor(request);
    const image = tool.name === "upload_image" ? mcpImageSchema.parse(args.input) : null;
    const imageBuffer = image ? Buffer.from(image.base64, "base64") : null;
    if (imageBuffer && imageBuffer.length > 5 * 1024 * 1024) throw new AppError("Image exceeds 5 MiB.", 400);
    const audit = tool.method === "GET" ? null : await services.auditService.record({
      guildId: session.activeGuildId, actorUserId: session.userId, actorUsername: session.username,
      action: "mcp.admin.requested", entityType: "McpOperation",
      payload: { tool: tool.name, arguments: image ? { contentType: image.contentType, bytes: imageBuffer!.length } : args },
    });
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(args.query ?? {})) query.set(key, String(value));
    const url = tool.path.replace(":id", encodeURIComponent(args.id ?? "")) + (query.size ? `?${query}` : "");
    const dispatchToken = randomBytes(24).toString("hex");
    const boundary = `mcp-${dispatchToken}`;
    const body = image && imageBuffer ? Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="image.${image.contentType.slice(6).replace("jpeg", "jpg")}"\r\nContent-Type: ${image.contentType}\r\n\r\n`),
      imageBuffer,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]) : args.input === undefined ? undefined : JSON.stringify(args.input);
    mcpDispatchTokens.add(dispatchToken);
    const response = await app.inject({
      method: tool.method, url,
      headers: {
        cookie: `dashboard_session=${request.cookies[SESSION_COOKIE_NAME] ?? ""}`,
        "x-points-accelerator-guild-id": session.activeGuildId,
        "x-points-accelerator-mcp-admin": dispatchToken,
        ...(body === undefined ? {} : { "content-type": image ? `multipart/form-data; boundary=${boundary}` : "application/json" }),
      },
      payload: body,
    }).finally(() => mcpDispatchTokens.delete(dispatchToken));
    if (audit) await services.auditService.record({
      guildId: session.activeGuildId, actorUserId: session.userId, actorUsername: session.username,
      action: "mcp.admin.completed", entityType: "McpOperation", entityId: audit.id,
      payload: { tool: tool.name, status: response.statusCode },
    });
    return reply.status(response.statusCode === 204 ? 200 : response.statusCode).send(response.body ? response.json() : { ok: true });
  });

  return app;
}
