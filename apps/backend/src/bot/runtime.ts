import { randomUUID } from "node:crypto";

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder,
  SlashCommandSubcommandBuilder,
  escapeMarkdown,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type GuildTextBasedChannel,
  GuildMember,
  type Message,
  type MessageReaction,
  type PartialMessageReaction,
  type PartialUser,
  type User,
} from "discord.js";

import type { AppEnv } from "../config/env.js";
import { resolveCapabilities, type ResolvedCapabilities } from "../domain/permissions.js";
import type { GuardedActivity } from "../services/channel-guard-service.js";
import type { AppServices } from "../services/app-services.js";
import { convertDonation } from "../services/economy-service.js";
import type { StorageService } from "../services/storage-service.js";
import { AppError } from "../utils/app-error.js";
import { decimalToNumber } from "../utils/decimal.js";
import { parseDuration } from "../utils/duration.js";
import { readBackendVersion, readChangelogEntry } from "./announcements.js";

type CooldownEntry = {
  seenAt: number;
};

type BettingCooldownEntry = {
  lastBetAt: number;
  offenses: number;
};

type CommandLedgerEntry = Awaited<ReturnType<AppServices["economyService"]["getLedger"]>>[number];
type GroupLeaderboardEntry = Awaited<ReturnType<AppServices["economyService"]["getLeaderboard"]>>[number];
type GuildConfig = Awaited<ReturnType<AppServices["configService"]["getOrCreate"]>>;
type GoFundMeLeaderboard = NonNullable<Awaited<ReturnType<AppServices["goFundMeService"]["getActiveLeaderboard"]>>>;
type ActiveAssignment = Awaited<ReturnType<AppServices["assignmentService"]["listActive"]>>[number];
type CurrencyLeaderboardEntry = Awaited<ReturnType<AppServices["participantService"]["getCurrencyLeaderboard"]>>[number];
type ParticipantDisplayEntry = {
  id: string;
  discordUserId?: string | null;
  discordUsername?: string | null;
  indexId: string;
};
type ShopListItem = Awaited<ReturnType<AppServices["shopService"]["list"]>>[number];
type UserRedemption = Awaited<
  ReturnType<AppServices["shopService"]["listPersonalRedemptionsByUser"]>
>[number];
type GuildMemberCollection = Awaited<
  ReturnType<NonNullable<ChatInputCommandInteraction["guild"]>["members"]["fetch"]>
>;
type GuildRoleCollection = Awaited<ReturnType<NonNullable<ChatInputCommandInteraction["guild"]>["roles"]["fetch"]>>;
type AssignmentLookupResult =
  | { kind: "resolved"; assignment: ActiveAssignment }
  | { kind: "ambiguous"; matches: ActiveAssignment[] }
  | { kind: "missing" };
type AwardSubcommand = "points" | "currency" | "currencygroup" | "currencybulk";
type DeductSubcommand = "group" | "member" | "mixed";
type AwardLikeCommandKey = `award:${AwardSubcommand}` | `deduct:${DeductSubcommand}`;
type PendingSubmissionReplacement = {
  createdAt: number;
  userId: string;
  guildId: string;
  assignmentId: string;
  participantId: string;
  text: string;
  imageUrl?: string;
  imageKey?: string;
  studentDisplay: string;
};

const CURRENCY_BULK_MAX_MEMBERS = 10;
const KAHOOT_WINNER_COUNT_MAX = 5;
const USER_MENTION_PATTERN = /^<@!?(\d{17,20})>$/;
const USER_MENTION_TOKEN_PATTERN = /<@!?(\d{17,20})>/g;

const DISCORD_SNOWFLAKE_PATTERN = /^\d{17,20}$/;

function isDiscordSnowflake(value: string | null | undefined): value is string {
  return typeof value === "string" && DISCORD_SNOWFLAKE_PATTERN.test(value);
}

const PAGINATION_VERSION = "v1";
const PAGINATION_PAGE_SIZE = 10;
const LEDGER_EMBED_COLOUR = 0x8b5cf6;
const LEDGER_DESCRIPTION_MAX = 300;
const LEDGER_FIELD_VALUE_MAX = 1024;
const ASSIGNMENT_CHOICE_FIELD_VALUE_MAX = 1024;
const MISSING_ASSIGNMENT_IDENTIFIER_MAX = 3900;
const LEADERBOARD_FEATURED_COUNT = 4;
const GROUP_LEADERBOARD_COLOUR = 0xf59e0b;
const FORBES_EMBED_COLOUR = 0x38bdf8;
const BALANCE_EMBED_COLOUR = 0x6366f1;
const STORE_EMBED_COLOUR = 0x10b981;
const INVENTORY_EMBED_COLOUR = 0xec4899;
const ASSIGNMENTS_EMBED_COLOUR = 0x14b8a6;
const GOFUNDME_EMBED_COLOUR = 0xf97316;
const GOFUNDME_BAR_SEGMENTS = 16;
const AUTOCOMPLETE_CHOICE_LIMIT = 25;
const AUTOCOMPLETE_CHOICE_NAME_MAX = 100;
const DEFAULT_ROLE_ACTION_COOLDOWN_SECONDS = 10;

type PaginationKind = "inventory" | "store" | "ledger" | "leaderboard" | "forbes" | "assignments";
type InventoryAudience = "personal" | "group";
type StoreAudience = "personal" | "group";

type PaginationCustomId = {
  kind: PaginationKind;
  subkey: string;
  ownerId: string;
  page: number;
};

function buildPaginationCustomId(
  kind: PaginationKind,
  subkey: string,
  ownerId: string,
  page: number,
): string {
  return [PAGINATION_VERSION, "page", kind, subkey, ownerId, String(page)].join(":");
}

function parsePaginationCustomId(raw: string): PaginationCustomId | null {
  const parts = raw.split(":");
  if (parts.length !== 6) return null;
  const [version, tag, kind, subkey, ownerId, pageRaw] = parts as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  if (version !== PAGINATION_VERSION || tag !== "page") return null;
  if (!["inventory", "store", "ledger", "leaderboard", "forbes", "assignments"].includes(kind)) return null;
  const page = Number.parseInt(pageRaw, 10);
  if (!Number.isFinite(page) || page < 1) return null;
  return { kind: kind as PaginationKind, subkey, ownerId, page };
}

function paginateArray<T>(items: T[], page: number) {
  const totalPages = Math.max(1, Math.ceil(items.length / PAGINATION_PAGE_SIZE));
  const clampedPage = Math.min(Math.max(1, page), totalPages);
  const start = (clampedPage - 1) * PAGINATION_PAGE_SIZE;
  const slice = items.slice(start, start + PAGINATION_PAGE_SIZE);
  return {
    slice,
    totalPages,
    clampedPage,
    hasPrev: clampedPage > 1,
    hasNext: clampedPage < totalPages,
    startIndex: start,
  };
}

function configureAwardLikeSubcommand(
  sub: SlashCommandSubcommandBuilder,
  commandKey: AwardLikeCommandKey,
  subcommandName: string,
  description: string,
) {
  const config = getAwardCommandConfig(commandKey);
  sub.setName(subcommandName).setDescription(description);

  if (config.includesGroupTargets) {
    sub.addStringOption((option) =>
      option.setName("targets").setDescription("Comma-separated group aliases or role mentions").setRequired(true),
    );
  }

  if (config.includesMembersList) {
    sub.addStringOption((option) =>
      option
        .setName("members")
        .setDescription(`Up to ${CURRENCY_BULK_MAX_MEMBERS} member mentions or IDs, separated by commas or spaces`)
        .setRequired(true),
    );
  }

  if (config.includesGroupPoints && config.groupAmountOptionName) {
    sub.addNumberOption((option) =>
      option
        .setName(config.groupAmountOptionName)
        .setDescription("Points delta for the target groups")
        .setRequired(true)
        .setMinValue(0.01),
    );
  }

  if (config.includesSingleMemberCurrency) {
    sub.addUserOption((option) =>
      option.setName("member").setDescription("Member whose wallet should change").setRequired(true),
    );
  }

  if (
    (config.includesSingleMemberCurrency || config.includesBulkMemberCurrency || config.includesMembersList) &&
    config.memberAmountOptionName
  ) {
    sub.addNumberOption((option) =>
      option
        .setName(config.memberAmountOptionName)
        .setDescription(
          config.includesBulkMemberCurrency
            ? "Currency delta for each eligible member in the selected groups"
            : config.includesMembersList
              ? "Currency delta awarded to each listed member"
              : "Currency delta for the selected member",
        )
        .setRequired(true)
        .setMinValue(0.01),
    );
  }

  sub.addStringOption((option) =>
    option
      .setName("reason")
      .setDescription(`${config.isDeduction ? "Deduction" : "Award"} reason`)
      .setRequired(false),
  );

  return sub;
}

function getAwardCommandConfig(commandKey: AwardLikeCommandKey) {
  switch (commandKey) {
    case "award:points":
      return {
        isDeduction: false,
        includesGroupTargets: true,
        includesGroupPoints: true,
        includesSingleMemberCurrency: false,
        includesBulkMemberCurrency: false,
        includesMembersList: false,
        groupAmountOptionName: "amount",
        memberAmountOptionName: null,
      };
    case "award:currency":
      return {
        isDeduction: false,
        includesGroupTargets: false,
        includesGroupPoints: false,
        includesSingleMemberCurrency: true,
        includesBulkMemberCurrency: false,
        includesMembersList: false,
        groupAmountOptionName: null,
        memberAmountOptionName: "amount",
      };
    case "award:currencygroup":
      return {
        isDeduction: false,
        includesGroupTargets: true,
        includesGroupPoints: false,
        includesSingleMemberCurrency: false,
        includesBulkMemberCurrency: true,
        includesMembersList: false,
        groupAmountOptionName: null,
        memberAmountOptionName: "amount",
      };
    case "award:currencybulk":
      return {
        isDeduction: false,
        includesGroupTargets: false,
        includesGroupPoints: false,
        includesSingleMemberCurrency: false,
        includesBulkMemberCurrency: false,
        includesMembersList: true,
        groupAmountOptionName: null,
        memberAmountOptionName: "amount",
      };
    case "deduct:group":
      return {
        isDeduction: true,
        includesGroupTargets: true,
        includesGroupPoints: true,
        includesSingleMemberCurrency: false,
        includesBulkMemberCurrency: false,
        includesMembersList: false,
        groupAmountOptionName: "points",
        memberAmountOptionName: null,
      };
    case "deduct:member":
      return {
        isDeduction: true,
        includesGroupTargets: false,
        includesGroupPoints: false,
        includesSingleMemberCurrency: true,
        includesBulkMemberCurrency: false,
        includesMembersList: false,
        groupAmountOptionName: null,
        memberAmountOptionName: "currency",
      };
    case "deduct:mixed":
      return {
        isDeduction: true,
        includesGroupTargets: true,
        includesGroupPoints: true,
        includesSingleMemberCurrency: true,
        includesBulkMemberCurrency: false,
        includesMembersList: false,
        groupAmountOptionName: "points",
        memberAmountOptionName: "currency",
      };
  }
}

function parseMembersList(raw: string): string[] {
  const tokens = raw
    .split(/[\s,]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);

  const ids: string[] = [];
  const seen = new Set<string>();
  const invalid: string[] = [];
  for (const token of tokens) {
    const mentionMatch = token.match(USER_MENTION_PATTERN);
    const id = mentionMatch?.[1] ?? (isDiscordSnowflake(token) ? token : null);
    if (!id) {
      invalid.push(token);
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }

  if (invalid.length > 0) {
    throw new AppError(
      `Could not parse these member mentions or IDs: ${invalid.join(", ")}. Use @mentions or 17–20 digit Discord IDs.`,
      400,
    );
  }
  return ids;
}

export type DashboardMember = {
  userId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  roleIds: string[];
  isGuildOwner: boolean;
  hasAdministrator: boolean;
  hasManageGuild: boolean;
};

export type GuildRoleMembership = {
  id: string;
  name: string;
  memberIds: string[];
};

export type GuildRoleMembershipSnapshot = {
  roles: GuildRoleMembership[];
  totalHumanMembers: number;
};

export interface BotRuntimeApi {
  getRoles(guildId: string): Promise<Array<{ id: string; name: string }>>;
  getTextChannels(guildId: string): Promise<Array<{ id: string; name: string }>>;
  getMembers(guildId: string): Promise<Array<{ id: string; name: string }>>;
  getRoleMembership(guildId: string): Promise<GuildRoleMembershipSnapshot | null>;
  getDashboardMember(guildId: string, userId: string): Promise<DashboardMember | null>;
  getGroupMemberCount(guildId: string, roleId: string): Promise<number | null>;
  getGroupMemberDiscordUserIds(guildId: string, roleId: string): Promise<string[] | null>;
  postListing(guildId: string, channelId: string, content: string): Promise<{ channelId: string; messageId: string } | null>;
  clearRedemptionButtons(channelId: string, messageId: string, statusLine: string): Promise<void>;
  listBotGuilds(): Promise<Array<{ id: string; name: string; iconUrl: string | null }>>;
}

function isDiscordUnknownMemberError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === 10007
  );
}

const DISCORD_FETCH_CACHE_TTL_MS = 60_000;

export class BotRuntime {
  private readonly passiveCooldowns = new Map<string, CooldownEntry>();
  private readonly actionCooldowns = new Map<string, CooldownEntry>();
  private readonly bettingCooldowns = new Map<string, BettingCooldownEntry>();
  private readonly luckyDrawTimers = new Map<string, NodeJS.Timeout>();
  private readonly pendingSubmissionReplacements = new Map<string, PendingSubmissionReplacement>();
  private client: Client | null = null;
  private isReady = false;
  private readonly membersCache: Map<string, { fetchedAt: number; value: Array<{ id: string; name: string }> }> = new Map();
  private readonly roleMembershipCache: Map<string, { fetchedAt: number; value: GuildRoleMembershipSnapshot }> = new Map();
  private readonly knownGuildIds = new Set<string>();

  public constructor(
    private readonly env: AppEnv,
    private readonly services: AppServices,
    private readonly storageService: StorageService,
  ) {}

  public async start() {
    if (!this.env.DISCORD_BOT_TOKEN) {
      return;
    }

    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.MessageContent,
      ],
      partials: [Partials.Channel, Partials.Message, Partials.Reaction],
    });

    this.client.once("ready", async () => {
      this.isReady = true;
      // Auto-provision GuildConfig rows for every guild the bot is currently in,
      // then register per-guild slash commands.
      if (this.client) {
        for (const guild of this.client.guilds.cache.values()) {
          await this.ensureKnownGuild(guild.id).catch((error) => {
            console.error("Failed to ensure guild config on ready", { guildId: guild.id, error });
          });
        }
      }
      // Back-compat: seed a config row for env.GUILD_ID even if the bot is not
      // (yet) in that guild — this preserves the existing single-guild deploy.
      if (this.env.GUILD_ID) {
        await this.ensureKnownGuild(this.env.GUILD_ID).catch((error) => {
          console.error("Failed to seed env GUILD_ID config", { guildId: this.env.GUILD_ID, error });
        });
      }
      await this.registerCommands();
      await this.announceDeploymentIfNew().catch((error) => {
        console.error("Failed to post deploy announcement", error);
      });
      await this.resumeLuckyDraws().catch((error) => {
        console.error("Failed to resume in-flight lucky draws", error);
      });
    });

    this.client.on("guildCreate", async (guild) => {
      try {
        await this.ensureKnownGuild(guild.id);
        await this.registerCommandsForGuild(guild.id);
      } catch (error) {
        console.error("Failed to onboard new guild", { guildId: guild.id, error });
      }
    });

    this.client.on("messageCreate", async (message) => {
      if (!message.guild || message.author.bot) {
        return;
      }

      // Only handle messages from guilds the bot has a config row for.
      const guildKnown = await this.ensureKnownGuild(message.guild.id);
      if (!guildKnown) {
        return;
      }

      const member = await this.resolveGuildMember(message.member, () =>
        message.member ? message.member.fetch() : Promise.resolve(null),
      );
      if (!member) {
        return;
      }

      if (await this.handleBotMention(message)) {
        return;
      }

      try {
        await this.handlePassiveMessage({
          guildId: message.guild.id,
          memberId: member.id,
          roleIds: this.getOrderedRoleIds(member),
          userId: message.author.id,
          username: message.author.username,
          messageId: message.id,
          content: message.content,
          channelId: message.channelId,
        });
      } catch (error) {
        console.error("passive message handling failed", error);
      }
    });

    this.client.on("messageReactionAdd", async (reaction, user) => {
      try {
        await this.handleBotReaction(reaction, user);
      } catch (error) {
        console.error("messageReactionAdd handling failed", error);
      }
    });

    this.client.on("interactionCreate", async (interaction) => {
      // Discord won't deliver interactions for guilds the bot isn't in, so we
      // just require *some* guild context (DM commands are not supported).
      if (!interaction.guildId) {
        return;
      }

      if (interaction.isAutocomplete()) {
        try {
          await this.handleAutocomplete(interaction);
        } catch (error) {
          console.error("Autocomplete handling failed", error);
        }
        return;
      }

      if (interaction.isButton()) {
        const buttonHandler = this.buttonHandlerFor(interaction.customId);
        if (buttonHandler) {
          try {
            await buttonHandler(interaction);
          } catch (error) {
            console.error("Button handling failed", { customId: interaction.customId, error });
            const message = error instanceof AppError ? error.message : "Unexpected button error.";
            try {
              if (interaction.replied || interaction.deferred) {
                await interaction.editReply({ content: message });
              } else {
                await interaction.reply({ content: message, ephemeral: true });
              }
            } catch (replyError) {
              console.error("Failed to send button error response", replyError);
            }
          }
          return;
        }
      }

      if (!interaction.isChatInputCommand()) {
        return;
      }

      try {
        await this.handleCommand(interaction);
        void this.postCommandLog(interaction, null);
      } catch (error) {
        console.error("Command handling failed", error);
        const message = error instanceof AppError ? error.message : "Unexpected command error.";
        try {
          if (interaction.replied || interaction.deferred) {
            await interaction.editReply({ content: message });
          } else {
            await interaction.reply({ content: message, ephemeral: true });
          }
        } catch (replyError) {
          console.error("Failed to send interaction error response", replyError);
        }
        void this.postCommandLog(interaction, error);
      }
    });

    await this.client.login(this.env.DISCORD_BOT_TOKEN);
  }

  private async handleBotMention(message: Message) {
    if (!this.client?.user || !message.mentions.has(this.client.user)) {
      return false;
    }

    if (message.reference?.messageId) {
      await this.handleReplySubmission(message);
      return true;
    }

    await message.reply("I am a helpful points bot.").catch(() => {});
    return true;
  }

  private async resolveGuildMember(
    member: GuildMember | null | undefined,
    fetchMember: () => Promise<GuildMember | null>,
  ): Promise<GuildMember | null> {
    if (member && !member.partial) {
      return member;
    }
    return fetchMember().catch(() => null);
  }

  private buttonHandlerFor(
    customId: string,
  ): ((interaction: ButtonInteraction) => Promise<void>) | null {
    if (customId.startsWith("redemption:")) {
      return (interaction) => this.handleRedemptionButton(interaction);
    }
    if (customId.startsWith("luckydraw:")) {
      return (interaction) => this.handleLuckyDrawButton(interaction);
    }
    if (customId.startsWith("submission:")) {
      return (interaction) => this.handleSubmissionButton(interaction);
    }
    if (customId.startsWith(`${PAGINATION_VERSION}:page:`)) {
      return (interaction) => this.handlePaginationButton(interaction);
    }
    return null;
  }

  public async stop() {
    for (const timer of this.luckyDrawTimers.values()) {
      clearTimeout(timer);
    }
    this.luckyDrawTimers.clear();
    this.client?.destroy();
    this.client = null;
    this.isReady = false;
  }

  private getOrderedRoleIds(member: GuildMember | null): string[] {
    if (!member) {
      return [];
    }

    return Array.from(member.roles.cache.entries())
      .map(([roleId, role]) => ({
        roleId,
        rawPosition: typeof role.rawPosition === "number" ? role.rawPosition : -1,
      }))
      .sort((left, right) => right.rawPosition - left.rawPosition || left.roleId.localeCompare(right.roleId))
      .map((role) => role.roleId);
  }

  /**
   * Idempotently ensures a GuildConfig row exists for `guildId` and remembers
   * the guild as "known" for cheap subsequent checks. Returns true on success.
   * Used by the message handler to gate passive earning, and by the ready/
   * guildCreate handlers to auto-provision new guilds.
   */
  private async ensureKnownGuild(guildId: string): Promise<boolean> {
    if (this.knownGuildIds.has(guildId)) {
      return true;
    }
    try {
      await this.services.configService.getOrCreate(guildId);
      this.knownGuildIds.add(guildId);
      return true;
    } catch (error) {
      console.error("ensureKnownGuild failed", { guildId, error });
      return false;
    }
  }

  public async listBotGuilds(): Promise<Array<{ id: string; name: string; iconUrl: string | null }>> {
    if (!this.client || !this.isReady) {
      // Throw so callers can distinguish "bot is in zero guilds" from "bot isn't
      // connected yet" — the dashboard falls back to GuildConfig rows in the
      // latter case so sessions aren't invalidated during startup.
      throw new AppError("Discord bot runtime is not connected.", 503);
    }
    return this.client.guilds.cache.map((g) => ({
      id: g.id,
      name: g.name,
      iconUrl: g.iconURL({ size: 128 }),
    }));
  }

  public async getRoles(guildId: string) {
    if (!this.client) {
      return [];
    }

    const guild = await this.client.guilds.fetch(guildId).catch(() => null);
    if (!guild) {
      return [];
    }

    const roles = await guild.roles.fetch();
    return roles
      .filter((role) => role !== null && !role.managed)
      .map((role) => ({
        id: role!.id,
        name: role!.name,
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  public async getTextChannels(guildId: string) {
    if (!this.client) {
      return [];
    }

    const guild = await this.client.guilds.fetch(guildId).catch(() => null);
    if (!guild) {
      return [];
    }

    const channels = await guild.channels.fetch();
    return channels
      .filter((channel) => channel?.type === ChannelType.GuildText)
      .map((channel) => ({
        id: channel!.id,
        name: channel!.name,
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  public async getMembers(guildId: string) {
    const now = Date.now();
    const cached = this.membersCache.get(guildId);
    if (cached && now - cached.fetchedAt < DISCORD_FETCH_CACHE_TTL_MS) {
      return cached.value;
    }

    if (!this.client) {
      return cached?.value ?? [];
    }

    const guild = await this.client.guilds.fetch(guildId).catch(() => null);
    if (!guild) {
      return cached?.value ?? [];
    }

    const members = await guild.members.fetch().catch(() => null);
    if (!members) {
      return cached?.value ?? [];
    }

    const value = Array.from(members.values())
      .filter((member) => !member.user.bot)
      .map((member) => ({
        id: member.user.id,
        name: member.displayName || member.user.username,
      }))
      .sort((left, right) => left.name.localeCompare(right.name));

    this.membersCache.set(guildId, { fetchedAt: now, value });
    return value;
  }

  public async getRoleMembership(guildId: string): Promise<GuildRoleMembershipSnapshot | null> {
    const now = Date.now();
    const cached = this.roleMembershipCache.get(guildId);
    if (cached && now - cached.fetchedAt < DISCORD_FETCH_CACHE_TTL_MS) {
      return cached.value;
    }

    if (!this.client) {
      return cached?.value ?? null;
    }

    const guild = await this.client.guilds.fetch(guildId).catch((error: unknown) => {
      console.error("Failed to fetch Discord guild for role suggestions", { guildId, error });
      return null;
    });
    if (!guild) {
      return cached?.value ?? null;
    }

    const members = await guild.members.fetch().catch((error: unknown) => {
      console.error("Failed to fetch Discord guild members for role suggestions", { guildId, error });
      return null;
    });
    if (!members) {
      const fallbackMembers = guild.members.cache;
      if (fallbackMembers.size === 0) {
        return cached?.value ?? null;
      }

      const fallbackSnapshot = this.buildRoleMembershipSnapshot(guild.id, fallbackMembers, guild.roles.cache);
      this.roleMembershipCache.set(guildId, { fetchedAt: now, value: fallbackSnapshot });
      return fallbackSnapshot;
    }

    const roles = await guild.roles.fetch().catch((error: unknown) => {
      console.error("Failed to fetch Discord guild roles for role suggestions", { guildId, error });
      return null;
    });
    const roleSource = roles ?? guild.roles.cache;
    if (roleSource.size === 0) {
      return cached?.value ?? null;
    }

    const snapshot = this.buildRoleMembershipSnapshot(guild.id, members, roleSource);
    this.roleMembershipCache.set(guildId, { fetchedAt: now, value: snapshot });
    return snapshot;
  }

  private buildRoleMembershipSnapshot(
    guildId: string,
    members: GuildMemberCollection,
    roles: NonNullable<GuildRoleCollection>,
  ): GuildRoleMembershipSnapshot {
    const humans = Array.from(members.values()).filter((member) => !member.user.bot);
    const roleMembers = new Map<string, string[]>();

    for (const member of humans) {
      for (const role of member.roles.cache.values()) {
        if (role.id === guildId) {
          continue;
        }
        const bucket = roleMembers.get(role.id);
        if (bucket) {
          bucket.push(member.user.id);
        } else {
          roleMembers.set(role.id, [member.user.id]);
        }
      }
    }

    const snapshot: GuildRoleMembership[] = [];
    for (const role of roles.values()) {
      if (!role || role.managed || role.id === guildId) {
        continue;
      }
      const memberIds = roleMembers.get(role.id) ?? [];
      snapshot.push({ id: role.id, name: role.name, memberIds });
    }

    return {
      roles: snapshot,
      totalHumanMembers: humans.length,
    };
  }

  public async getDashboardMember(guildId: string, userId: string): Promise<DashboardMember | null> {
    if (!this.client) {
      throw new AppError("Discord member lookup is unavailable because the bot is not connected.", 503);
    }

    const guild = await this.client.guilds
      .fetch(guildId)
      .catch((error: unknown) => {
        throw new AppError(
          `Discord guild lookup failed${error instanceof Error && error.message ? `: ${error.message}` : "."}`,
          503,
        );
      });

    const member = await guild.members.fetch(userId).catch((error: unknown) => {
      if (isDiscordUnknownMemberError(error)) {
        return null;
      }

      throw new AppError(
        `Discord member lookup failed${error instanceof Error && error.message ? `: ${error.message}` : "."}`,
        503,
      );
    });

    if (!member) {
      return null;
    }

    return {
      userId: member.user.id,
      username: member.user.username,
      displayName: member.displayName,
      avatarUrl: member.displayAvatarURL({ size: 128 }) || null,
      roleIds: this.getOrderedRoleIds(member),
      isGuildOwner: guild.ownerId === member.id,
      hasAdministrator: member.permissions.has(PermissionFlagsBits.Administrator),
      hasManageGuild: member.permissions.has(PermissionFlagsBits.ManageGuild),
    };
  }

  public async getGroupMemberCount(guildId: string, roleId: string): Promise<number | null> {
    const memberIds = await this.getGroupMemberDiscordUserIds(guildId, roleId);
    return memberIds?.length ?? null;
  }

  public async getGroupMemberDiscordUserIds(guildId: string, roleId: string): Promise<string[] | null> {
    if (!this.client) {
      return null;
    }

    const guild = await this.client.guilds.fetch(guildId).catch(() => null);
    if (!guild) {
      return null;
    }

    const group = await this.services.groupService.resolveGroupByIdentifier(guildId, roleId);
    if (!group) {
      return null;
    }

    const eligibleMembers = await this.getEligibleGroupMembers({
      guildId,
      groupId: group.id,
      roleId,
      guild,
    }).catch(() => null);
    if (!eligibleMembers) {
      return null;
    }

    return eligibleMembers.map((member) => member.user.id);
  }

  private async resolveGuildTextChannel(guildId: string, channelId: string): Promise<GuildTextBasedChannel | null> {
    if (!this.client) {
      return null;
    }

    const channel = await this.client.channels.fetch(channelId, { force: true }).catch(() => null);
    if (!channel || !channel.isTextBased() || !("guildId" in channel) || channel.guildId !== guildId) {
      return null;
    }

    return channel as GuildTextBasedChannel;
  }

  /**
   * Mirrors a slash command, and whether it failed, to the guild's configured
   * log channel. Runs after the reply and never fails the command.
   */
  private async postCommandLog(interaction: ChatInputCommandInteraction, error: unknown) {
    try {
      const guildId = interaction.guildId;
      if (!guildId) return;
      const config = await this.services.configService.getOrCreate(guildId);
      if (!config.commandLogChannelId) return;
      const channel = await this.resolveGuildTextChannel(guildId, config.commandLogChannelId);
      if (!channel) return;
      const outcome = error === null ? "" : ` (failed: ${error instanceof AppError ? error.message : "unexpected error"})`;
      const prefix = `<@${interaction.user.id}> used \``;
      const suffix = `\` in <#${interaction.channelId}>${outcome}`.slice(0, 1000);
      // Options can be long (a reason can exceed 2000 characters); shorten the
      // command, not the outcome, to fit Discord's message limit.
      let command = interaction.toString().replace(/`/g, "'");
      const room = 2000 - prefix.length - suffix.length;
      if (command.length > room) command = `${command.slice(0, room - 1)}…`;
      await channel.send({
        content: `${prefix}${command}${suffix}`,
        allowedMentions: { parse: [] },
      });
    } catch (logError) {
      console.error("Failed to post command log", logError);
    }
  }

  public async postListing(guildId: string, channelId: string, content: string): Promise<{ channelId: string; messageId: string } | null> {
    // Verify the actual fetched destination, not just a previously validated setting.
    const channel = await this.resolveGuildTextChannel(guildId, channelId);
    if (!channel) {
      return null;
    }

    const sent = await channel.send(content);
    return {
      channelId: sent.channelId,
      messageId: sent.id,
    };
  }

  private async announceDeploymentIfNew() {
    if (!this.client) return;

    const version = await readBackendVersion();
    if (!version) return;

    const entry = await readChangelogEntry(version);
    if (!entry || entry.body.length === 0) return;

    const configs = await this.services.configService.listAll();
    for (const config of configs) {
      if (!config.announcementsChannelId) continue;
      if (config.lastAnnouncedVersion === version) continue;

      const channel = await this.client.channels.fetch(config.announcementsChannelId).catch(() => null);
      if (!channel || !channel.isTextBased()) continue;

      const appName = config.appName || this.env.PUBLIC_APP_NAME;
      const embed = new EmbedBuilder()
        .setColor(0x22c55e)
        .setTitle(`${appName} — v${version}`)
        .setDescription(entry.body.slice(0, 4000));

      try {
        await (channel as GuildTextBasedChannel).send({ embeds: [embed] });
      } catch (error: unknown) {
        console.error("Failed to post deploy announcement", { guildId: config.guildId, error });
        // Leave lastAnnouncedVersion untouched so a future restart retries the announcement.
        continue;
      }
      await this.services.configService.markAnnounced(config.guildId, version).catch((error: unknown) => {
        console.error("Failed to mark deploy announced", { guildId: config.guildId, error });
      });
    }
  }

  public async clearRedemptionButtons(channelId: string, messageId: string, statusLine: string): Promise<void> {
    if (!this.client) {
      return;
    }

    const channel = await this.client.channels.fetch(channelId).catch(() => null);
    if (!channel || !channel.isTextBased()) {
      return;
    }

    const message = await (channel as GuildTextBasedChannel).messages.fetch(messageId).catch(() => null);
    if (!message) {
      return;
    }

    const original = message.content ?? "";
    const suffix = statusLine ? `\n\n${statusLine}` : "";
    await message
      .edit({
        content: `${original}${suffix}`,
        components: [],
        allowedMentions: { parse: [] },
      })
      .catch((error: unknown) => {
        console.error("Failed to clear redemption buttons", error);
      });
  }

  private buildRedemptionActionRow(redemptionId: string) {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`redemption:fulfil:${redemptionId}`)
        .setLabel("Mark fulfilled")
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`redemption:cancel:${redemptionId}`)
        .setLabel("Cancel & refund")
        .setStyle(ButtonStyle.Danger),
    );
  }

  private async postRedemptionFulfilmentNotice(params: {
    channelId: string;
    ownerUserId: string | null;
    merchantRoleIds: string[];
    buyerUserId: string;
    buyerMention: string;
    shopItemName: string;
    shopItemEmoji: string;
    quantity: number;
    redemptionId: string;
    audience: "INDIVIDUAL" | "GROUP";
    groupName: string;
    fulfillmentInstructions: string | null;
  }): Promise<{ channelId: string; messageId: string } | null> {
    if (!this.client) {
      return null;
    }

    const channel = await this.client.channels.fetch(params.channelId).catch(() => null);
    if (!channel || !channel.isTextBased()) {
      return null;
    }

    const validOwnerId = isDiscordSnowflake(params.ownerUserId) ? params.ownerUserId : null;
    const ownerMention = validOwnerId ? `<@${validOwnerId}>` : null;
    const validMerchantRoleIds = params.merchantRoleIds.filter(isDiscordSnowflake);
    const merchantRoleMentions = validMerchantRoleIds.map((roleId) => `<@&${roleId}>`);
    const subject =
      params.audience === "GROUP"
        ? `${params.buyerMention} (on behalf of **${params.groupName}**)`
        : params.buyerMention;
    const fulfilmentLine = params.fulfillmentInstructions
      ? `\nFulfilment notes: ${params.fulfillmentInstructions}`
      : "";
    const headerMentions = [ownerMention, ...merchantRoleMentions].filter((value): value is string => value !== null);
    const header = headerMentions.length > 0 ? `${headerMentions.join(" ")} heads up — ` : "";
    const content = `${header}${subject} purchased ${params.shopItemEmoji} **${params.shopItemName}**${
      params.quantity > 1 ? ` x${params.quantity}` : ""
    }.\nRedemption ID: \`${params.redemptionId}\`${fulfilmentLine}`;

    const mentionUsers = [params.buyerUserId, ...(validOwnerId ? [validOwnerId] : [])].filter(
      isDiscordSnowflake,
    );
    const mentionRoles = validMerchantRoleIds;

    const sent = await (channel as GuildTextBasedChannel)
      .send({
        content,
        components: [this.buildRedemptionActionRow(params.redemptionId)],
        allowedMentions: { users: mentionUsers, roles: mentionRoles },
      })
      .catch((error: unknown) => {
        console.error("Failed to post redemption fulfilment notice", error);
        return null;
      });

    if (!sent) {
      return null;
    }

    return { channelId: sent.channelId, messageId: sent.id };
  }

  private buildSubmissionActionRow(submissionId: string) {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`submission:approve:${submissionId}`)
        .setLabel("Accept")
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`submission:outstanding:${submissionId}`)
        .setLabel("Outstanding")
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`submission:reject:${submissionId}`)
        .setLabel("Reject")
        .setStyle(ButtonStyle.Danger),
    );
  }

  private buildSubmissionReplaceRow(token: string) {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`submission:replace:${token}`)
        .setLabel("Replace submission")
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`submission:keep:${token}`)
        .setLabel("Keep current")
        .setStyle(ButtonStyle.Secondary),
    );
  }

  private async postSubmissionFeedEntry(params: {
    channelId: string;
    submissionId: string;
    studentUserId: string | null;
    studentDisplay: string;
    assignmentTitle: string;
    groupName: string;
    text: string;
    imageUrl: string | null;
  }): Promise<{ channelId: string; messageId: string } | null> {
    if (!this.client) {
      return null;
    }

    const channel = await this.client.channels.fetch(params.channelId).catch(() => null);
    if (!channel || !channel.isTextBased()) {
      console.error("Submission feed channel is missing or not text-based", {
        submissionId: params.submissionId,
        channelId: params.channelId,
      });
      return null;
    }

    const validUserId = isDiscordSnowflake(params.studentUserId) ? params.studentUserId : null;
    // Escape student-controlled text so titles/group names with `**`, backticks, or
    // bare `<@…>` strings can't break formatting or impersonate a mention.
    const safeStudentDisplay = validUserId ? null : escapeMarkdown(params.studentDisplay);
    const studentMention = validUserId ? `<@${validUserId}>` : safeStudentDisplay;
    const safeTitle = escapeMarkdown(params.assignmentTitle);
    const safeGroupName = params.groupName ? escapeMarkdown(params.groupName) : "No group";
    const trimmedText = params.text.trim();
    const mediaLabel = params.imageUrl ? `[Submission file](${params.imageUrl})` : "No attachment";
    const fields: { name: string; value: string; inline: boolean }[] = [
      {
        name: "Awaiting review",
        value: `📝 **${safeTitle}**\n${safeGroupName} · ${studentMention ?? "Unknown"}`,
        inline: false,
      },
      { name: "Group", value: safeGroupName, inline: true },
      { name: "ID", value: `\`${params.submissionId.slice(0, 8)}\``, inline: true },
      { name: "Media", value: mediaLabel, inline: true },
    ];
    if (trimmedText) {
      const preview = trimmedText.length > 700 ? `${trimmedText.slice(0, 697)}...` : trimmedText;
      fields.push({ name: "Note", value: preview, inline: false });
    }
    const embed = new EmbedBuilder()
      .setColor(FORBES_EMBED_COLOUR)
      .setTitle("Submission Review Board")
      .setDescription("Newest submission ready for admin review.")
      .addFields(fields)
      .setFooter({ text: "Accept awards base rewards. Outstanding adds bonus rewards. Reject lets the student resubmit." });

    const messagePayload = {
      embeds: [embed],
      components: [this.buildSubmissionActionRow(params.submissionId)],
      allowedMentions: { parse: [], users: validUserId ? [validUserId] : [] },
    };
    const textChannel = channel as GuildTextBasedChannel;

    const sent = params.imageUrl
      ? await textChannel
          .send({
            ...messagePayload,
            files: [{ attachment: params.imageUrl, name: this.buildSubmissionMediaFilename(params.imageUrl) }],
          })
          .catch(async (error: unknown) => {
            console.error("Failed to attach submission media; posting link-only feed entry", {
              submissionId: params.submissionId,
              channelId: params.channelId,
              error,
            });
            return textChannel.send(messagePayload).catch((fallbackError: unknown) => {
              console.error("Failed to post submission feed entry", {
                submissionId: params.submissionId,
                channelId: params.channelId,
                error: fallbackError,
              });
              return null;
            });
          })
      : await textChannel.send(messagePayload).catch((error: unknown) => {
          console.error("Failed to post submission feed entry", {
            submissionId: params.submissionId,
            channelId: params.channelId,
            error,
          });
          return null;
        });

    if (!sent) {
      return null;
    }

    return { channelId: sent.channelId, messageId: sent.id };
  }

  private buildSubmissionMediaFilename(mediaUrl: string) {
    try {
      const pathname = new URL(mediaUrl).pathname;
      const filename = pathname.split("/").filter(Boolean).at(-1);
      if (filename) {
        return filename.replace(/[^\w.-]/g, "_");
      }
    } catch {
      // Fall through to the generic name below.
    }

    return "submission-file";
  }

  private async broadcastSubmissionToFeed(params: {
    guildId: string;
    submissionId: string;
    studentUserId: string | null;
    studentDisplay: string;
    assignmentTitle: string;
    groupName: string;
    text: string;
    imageUrl: string | null;
  }): Promise<void> {
    const config = await this.services.configService.getOrCreate(params.guildId);
    if (!config.submissionFeedChannelId) {
      return;
    }

    const posted = await this.postSubmissionFeedEntry({
      channelId: config.submissionFeedChannelId,
      submissionId: params.submissionId,
      studentUserId: params.studentUserId,
      studentDisplay: params.studentDisplay,
      assignmentTitle: params.assignmentTitle,
      groupName: params.groupName,
      text: params.text,
      imageUrl: params.imageUrl,
    });

    if (posted) {
      const stamped = await this.services.submissionService
        .setFeedMessage({
          guildId: params.guildId,
          submissionId: params.submissionId,
          feedChannelId: posted.channelId,
          feedMessageId: posted.messageId,
        })
        .catch((error: unknown) => {
          console.error("Failed to record submission feed message id", {
            submissionId: params.submissionId,
            error,
          });
          return true;
        });

      if (!stamped) {
        // Submission was deleted between post and stamp — clean up the orphan.
        await this.deleteSubmissionFeedMessage({
          channelId: posted.channelId,
          messageId: posted.messageId,
        });
      }
    }
  }

  private async deleteSubmissionFeedMessage(params: { channelId: string; messageId: string }) {
    if (!this.client) {
      return;
    }
    const channel = await this.client.channels.fetch(params.channelId).catch(() => null);
    if (!channel || !channel.isTextBased()) {
      return;
    }
    await (channel as GuildTextBasedChannel).messages
      .delete(params.messageId)
      .catch((error: unknown) => {
        console.error("Failed to delete stale submission feed message", error);
      });
  }

  private buildPaginationRow(
    kind: PaginationKind,
    subkey: string,
    ownerId: string,
    page: number,
    hasPrev: boolean,
    hasNext: boolean,
  ) {
    if (!hasPrev && !hasNext) {
      return null;
    }
    const prev = new ButtonBuilder()
      .setCustomId(buildPaginationCustomId(kind, subkey, ownerId, Math.max(1, page - 1)))
      .setLabel("Prev")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!hasPrev);
    const next = new ButtonBuilder()
      .setCustomId(buildPaginationCustomId(kind, subkey, ownerId, page + 1))
      .setLabel("Next")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!hasNext);
    return new ActionRowBuilder<ButtonBuilder>().addComponents(prev, next);
  }

  private async handlePaginationButton(interaction: ButtonInteraction) {
    const parsed = parsePaginationCustomId(interaction.customId);
    if (!parsed) {
      return;
    }

    const isEphemeralSource = Boolean(interaction.message.flags?.has?.(MessageFlags.Ephemeral));
    if (!isEphemeralSource && parsed.kind !== "assignments" && parsed.ownerId !== interaction.user.id) {
      await interaction.reply({
        content: "Only the person who ran this command can page through it.",
        ephemeral: true,
      });
      return;
    }

    if (!interaction.guildId) {
      return;
    }
    const guildId = interaction.guildId;

    // Acknowledge within Discord's 3-second window before running DB/guild fetches,
    // which for /forbes pagination can exceed the limit on cold caches.
    await interaction.deferUpdate();

    const view = await (async () => {
      switch (parsed.kind) {
        case "inventory":
          return this.buildInventoryView({
            guildId,
            ownerId: parsed.ownerId,
            audience: parsed.subkey === "group" ? "group" : "personal",
            page: parsed.page,
            guild: interaction.guild,
          });
        case "store":
          return this.buildStoreView({
            guildId,
            ownerId: parsed.ownerId,
            audience: parsed.subkey === "group" ? "group" : "personal",
            page: parsed.page,
          });
        case "ledger":
          return this.buildLedgerView({ guildId, ownerId: parsed.ownerId, page: parsed.page });
        case "leaderboard":
          return this.buildLeaderboardView({ guildId, ownerId: parsed.ownerId, page: parsed.page });
        case "forbes":
          return this.buildForbesView({
            guildId,
            ownerId: parsed.ownerId,
            page: parsed.page,
            guild: interaction.guild,
          });
        case "assignments":
          return this.buildAssignmentsView({ guildId, ownerId: parsed.ownerId, page: parsed.page });
      }
    })();

    await interaction.editReply({ embeds: [view.embed], components: view.row ? [view.row] : [] });
  }

  private async buildInventoryView(params: {
    guildId: string;
    ownerId: string;
    audience: InventoryAudience;
    page: number;
    guild: ChatInputCommandInteraction["guild"] | null;
    displayName?: string;
  }) {
    const config = await this.services.configService.getOrCreate(params.guildId);
    const redemptions = await this.fetchInventoryRedemptions(params);
    const paged = paginateArray(redemptions, params.page);
    const displayName = params.displayName ?? (await this.resolveOwnerDisplayName(params.guild, params.ownerId));
    const embed = this.buildInventoryEmbed({
      redemptions,
      config,
      displayName,
      audience: params.audience,
      paged,
    });
    const row = this.buildPaginationRow(
      "inventory",
      params.audience,
      params.ownerId,
      paged.clampedPage,
      paged.hasPrev,
      paged.hasNext,
    );
    return { embed, row };
  }

  private async fetchInventoryRedemptions(params: {
    guildId: string;
    ownerId: string;
    audience: InventoryAudience;
    guild: ChatInputCommandInteraction["guild"] | null;
  }): Promise<UserRedemption[]> {
    if (params.audience === "personal") {
      return this.services.shopService.listPersonalRedemptionsByUser(params.guildId, params.ownerId);
    }
    const member = await params.guild?.members.fetch(params.ownerId).catch(() => null);
    const roleIds = member ? this.getOrderedRoleIds(member) : [];
    const group = await this.services.groupService
      .resolveGroupFromRoleIds(params.guildId, roleIds)
      .catch(() => null);
    if (!group) {
      return [];
    }
    return this.services.shopService.listGroupRedemptionsByGroup(params.guildId, group.id);
  }

  private async resolveOwnerDisplayName(
    guild: ChatInputCommandInteraction["guild"] | null,
    ownerId: string,
  ) {
    const member = await guild?.members.fetch(ownerId).catch(() => null);
    return member?.displayName ?? member?.user?.globalName ?? member?.user?.username ?? ownerId;
  }

  private async buildStoreView(params: {
    guildId: string;
    ownerId: string;
    audience: StoreAudience;
    page: number;
  }) {
    const [config, items] = await Promise.all([
      this.services.configService.getOrCreate(params.guildId),
      this.services.shopService.list(params.guildId),
    ]);
    const wantedAudience = params.audience === "group" ? "GROUP" : "INDIVIDUAL";
    const filtered = items.filter((item) => item.enabled && item.audience === wantedAudience);
    const paged = paginateArray(filtered, params.page);
    const embed = this.buildStoreEmbed({
      config,
      audience: params.audience,
      totalItems: filtered.length,
      paged,
    });
    const row = this.buildPaginationRow(
      "store",
      params.audience,
      params.ownerId,
      paged.clampedPage,
      paged.hasPrev,
      paged.hasNext,
    );
    return { embed, row, totalItems: filtered.length };
  }

  private async buildLedgerView(params: { guildId: string; ownerId: string; page: number }) {
    const config = await this.services.configService.getOrCreate(params.guildId);
    let page = Math.max(1, params.page);
    let offset = (page - 1) * PAGINATION_PAGE_SIZE;
    let entries = await this.services.economyService.getLedger(params.guildId, {
      limit: PAGINATION_PAGE_SIZE + 1,
      offset,
    });
    // Stale custom_id can point past the end (data shrank since the buttons were posted).
    // Fall back to page 1 so users aren't stranded on an empty page.
    if (entries.length === 0 && page > 1) {
      page = 1;
      offset = 0;
      entries = await this.services.economyService.getLedger(params.guildId, {
        limit: PAGINATION_PAGE_SIZE + 1,
        offset,
      });
    }
    const hasNext = entries.length > PAGINATION_PAGE_SIZE;
    const visible = entries.slice(0, PAGINATION_PAGE_SIZE);
    const embed = this.buildLedgerEmbed(visible, config, page, offset);
    const row = this.buildPaginationRow("ledger", "-", params.ownerId, page, page > 1, hasNext);
    return { embed, row, entryCount: visible.length };
  }

  private async buildLeaderboardView(params: { guildId: string; ownerId: string; page: number }) {
    const [leaderboard, config] = await Promise.all([
      this.services.economyService.getLeaderboard(params.guildId),
      this.services.configService.getOrCreate(params.guildId),
    ]);
    const paged = paginateArray(leaderboard, params.page);
    const embed = this.buildGroupLeaderboardEmbed(leaderboard, config, paged);
    const row = this.buildPaginationRow(
      "leaderboard",
      "-",
      params.ownerId,
      paged.clampedPage,
      paged.hasPrev,
      paged.hasNext,
    );
    return { embed, row, totalEntries: leaderboard.length };
  }

  private async buildForbesView(params: {
    guildId: string;
    ownerId: string;
    page: number;
    guild: ChatInputCommandInteraction["guild"] | null;
  }) {
    const [leaderboard, config] = await Promise.all([
      this.services.participantService.getCurrencyLeaderboard(params.guildId),
      this.services.configService.getOrCreate(params.guildId),
    ]);
    const paged = paginateArray(leaderboard, params.page);
    const displayNames = await this.resolveParticipantDisplayNames(params.guild, paged.slice);
    const embed = this.buildForbesEmbed(leaderboard, displayNames, config, paged);
    const row = this.buildPaginationRow(
      "forbes",
      "-",
      params.ownerId,
      paged.clampedPage,
      paged.hasPrev,
      paged.hasNext,
    );
    return { embed, row, totalEntries: leaderboard.length };
  }

  private async buildAssignmentsView(params: { guildId: string; ownerId: string; page: number }) {
    const participant = await this.services.participantService
      .findByDiscordUser(params.guildId, params.ownerId)
      .catch(() => null);
    const [config, activeAssignments, submittedAssignmentIds] = await Promise.all([
      this.services.configService.getOrCreate(params.guildId),
      this.services.assignmentService.listActive(params.guildId),
      participant
        ? this.services.submissionService.listAssignmentIdsForParticipant({
            guildId: params.guildId,
            participantId: participant.id,
          })
        : Promise.resolve(new Set<string>()),
    ]);
    const assignments = this.sortAssignmentsRecentFirst(activeAssignments);
    const paged = paginateArray(assignments, params.page);
    const embed = this.buildAssignmentsEmbed(assignments, config, paged, submittedAssignmentIds);
    const row = this.buildPaginationRow(
      "assignments",
      "-",
      params.ownerId,
      paged.clampedPage,
      paged.hasPrev,
      paged.hasNext,
    );
    return { embed, row, totalEntries: assignments.length };
  }

  private async checkRedemptionActorPermissions(params: {
    guildId: string;
    redemption: NonNullable<Awaited<ReturnType<AppServices["shopService"]["getRedemption"]>>>;
    actorUserId: string;
    memberPermissions: ChatInputCommandInteraction["memberPermissions"];
    roleIds: string[];
  }): Promise<{ isOwner: boolean; isStaff: boolean; isFulfiller: boolean }> {
    // Authorize against the owner snapshot recorded when a notice was posted,
    // so re-assigning the item later doesn't yank fulfil/cancel rights from
    // the person actually @mentioned in the channel. fulfilmentMessageId is
    // the proxy for "snapshot recorded": once non-null, ownerUserIdAtPurchase
    // is the source of truth — it may itself be null, meaning the item had no
    // owner at purchase time. Only fall back to the live item owner for
    // legacy rows that never had a notice posted.
    const snapshotTaken = params.redemption.fulfilmentMessageId !== null;
    const ownerForRedemption = snapshotTaken
      ? params.redemption.ownerUserIdAtPurchase
      : params.redemption.shopItem.ownerUserId;
    const isOwner =
      ownerForRedemption !== null && ownerForRedemption === params.actorUserId;
    const hasStaffPerms = params.memberPermissions
      ? params.memberPermissions.has(PermissionFlagsBits.Administrator) ||
        params.memberPermissions.has(PermissionFlagsBits.ManageGuild)
      : false;

    const capabilities = await this.services.roleCapabilityService.listForRoleIds(
      params.guildId,
      params.roleIds,
    );
    const resolved = resolveCapabilities(capabilities);

    let isStaff = hasStaffPerms;
    if (!isStaff) {
      isStaff = resolved.canManageDashboard || resolved.canAward || resolved.canDeduct;
    }

    const fulfillerRoleId = params.redemption.shopItem.fulfillerRoleId;
    const isFulfiller =
      resolved.canSell || (fulfillerRoleId !== null && params.roleIds.includes(fulfillerRoleId));

    return { isOwner, isStaff, isFulfiller };
  }

  private async handleRedemptionButton(interaction: ButtonInteraction) {
    const parts = interaction.customId.split(":");
    if (parts.length !== 3 || parts[0] !== "redemption") {
      return;
    }

    if (!interaction.guildId) {
      return;
    }
    const guildId = interaction.guildId;

    const [, action, redemptionId] = parts;
    if (action !== "fulfil" && action !== "cancel") {
      return;
    }

    const redemption = await this.services.shopService.getRedemption(guildId, redemptionId);
    if (!redemption) {
      await interaction.reply({ content: "Redemption not found.", ephemeral: true });
      return;
    }

    const guildMember = await interaction.guild?.members
      .fetch(interaction.user.id)
      .catch(() => null) ?? null;
    const rawMember = interaction.member;
    const apiRoleIds =
      rawMember && "roles" in rawMember && Array.isArray((rawMember as { roles: unknown }).roles)
        ? ((rawMember as { roles: string[] }).roles)
        : [];
    const roleIds = guildMember ? this.getOrderedRoleIds(guildMember) : apiRoleIds;
    const memberPermissions = interaction.memberPermissions ?? guildMember?.permissions ?? null;
    const { isOwner, isStaff, isFulfiller } = await this.checkRedemptionActorPermissions({
      guildId,
      redemption,
      actorUserId: interaction.user.id,
      memberPermissions,
      roleIds,
    });

    if (!isOwner && !isStaff && !isFulfiller) {
      await interaction.reply({
        content: "Only the item owner, fulfiller role, or staff can act on this purchase.",
        ephemeral: true,
      });
      return;
    }

    await interaction.deferUpdate();

    const nextStatus = action === "fulfil" ? "FULFILLED" : "CANCELED";

    try {
      const { redemption: updated, changed } = await this.services.shopService.updateRedemptionStatus({
        guildId,
        redemptionId,
        status: nextStatus,
        actorUserId: interaction.user.id,
        actorUsername: interaction.user.username,
      });

      if (!changed) {
        await interaction.followUp({
          content: `Redemption \`${redemptionId}\` is already **${updated.status}**.`,
          ephemeral: true,
        });
        return;
      }

      const actionLabel =
        nextStatus === "FULFILLED"
          ? `fulfilled by <@${interaction.user.id}>`
          : `cancelled and refunded by <@${interaction.user.id}>`;

      const originalContent = interaction.message?.content ?? `Redemption \`${redemptionId}\``;
      await interaction.editReply({
        content: `${originalContent}\n\n**Status:** ${updated.status} — ${actionLabel}.`,
        components: [],
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      const message = error instanceof AppError ? error.message : "Failed to update redemption.";
      await interaction.followUp({ content: message, ephemeral: true });
    }
  }

  private async handleSubmissionButton(interaction: ButtonInteraction) {
    const parts = interaction.customId.split(":");
    if (parts.length !== 3 || parts[0] !== "submission") {
      return;
    }

    if (!interaction.guildId) {
      return;
    }
    const guildId = interaction.guildId;

    const [, action, submissionId] = parts;
    if (action === "replace" || action === "keep") {
      await this.handleSubmissionReplacementButton(interaction, action, submissionId);
      return;
    }

    if (action !== "approve" && action !== "outstanding" && action !== "reject") {
      return;
    }

    const isRewardAction = action === "approve" || action === "outstanding";

    // Defer immediately so slow auth/work stays inside Discord's 3s acknowledgement
    // window. Reward actions use deferUpdate (we'll edit the original feed message);
    // reject uses an ephemeral reply (we'll delete the original message separately).
    if (isRewardAction) {
      await interaction.deferUpdate();
    } else {
      await interaction.deferReply({ ephemeral: true });
    }

    const respondWithError = async (message: string) => {
      if (isRewardAction) {
        await interaction.followUp({ content: message, ephemeral: true }).catch(() => {});
      } else {
        await interaction.editReply({ content: message }).catch(() => {});
      }
    };

    const guildMember = await interaction.guild?.members
      .fetch(interaction.user.id)
      .catch(() => null) ?? null;
    const rawMember = interaction.member;
    const apiRoleIds =
      rawMember && "roles" in rawMember && Array.isArray((rawMember as { roles: unknown }).roles)
        ? ((rawMember as { roles: string[] }).roles)
        : [];
    const roleIds = guildMember ? this.getOrderedRoleIds(guildMember) : apiRoleIds;
    const reviewConfig = isRewardAction
      ? await this.services.configService.getOrCreate(guildId)
      : null;

    try {
      await this.assertCanManageSubmissions(guildId, guildMember, roleIds, reviewConfig ?? undefined);
    } catch (error) {
      const message = error instanceof AppError ? error.message : "Only staff can review submissions.";
      await respondWithError(message);
      return;
    }

    if (isRewardAction) {
      const status = action === "outstanding" ? "OUTSTANDING" : "APPROVED";
      let reviewed: Awaited<ReturnType<AppServices["submissionService"]["review"]>>;
      try {
        reviewed = await this.services.submissionService.review({
          guildId,
          submissionId,
          status,
          reviewedByUserId: interaction.user.id,
          reviewedByUsername: interaction.user.username,
        });
      } catch (error) {
        const message = error instanceof AppError ? error.message : "Failed to review submission.";
        await respondWithError(message);
        return;
      }

      const config = reviewConfig ?? await this.services.configService.getOrCreate(guildId);
      const rewardParts: string[] = [];
      if (reviewed.pointsAwarded && reviewed.pointsAwarded > 0) {
        rewardParts.push(this.formatPointsAmount(reviewed.pointsAwarded, config));
      }
      if (reviewed.currencyAwarded && reviewed.currencyAwarded > 0) {
        rewardParts.push(this.formatCurrencyAmount(reviewed.currencyAwarded, config));
      }
      const rewardSuffix = rewardParts.length > 0 ? ` — +${rewardParts.join(" + ")}` : "";
      const reviewLabel = status === "OUTSTANDING" ? "Outstanding" : "Approved";
      const reviewIcon = status === "OUTSTANDING" ? "⭐" : "✅";
      const approvalLine = `\n\n${reviewIcon} ${reviewLabel} by <@${interaction.user.id}>${rewardSuffix}`;
      const rawOriginal = interaction.message?.content ?? "";
      const maxOriginalLen = Math.max(0, 1900 - approvalLine.length);
      const trimmedOriginal =
        rawOriginal.length > maxOriginalLen ? `${rawOriginal.slice(0, maxOriginalLen)}…` : rawOriginal;
      const updatedContent = `${trimmedOriginal}${approvalLine}`.trim();

      try {
        await interaction.editReply({
          content: updatedContent,
          components: [],
          allowedMentions: { parse: [] },
        });
      } catch (error) {
        console.error("Failed to update submission feed message after review", { submissionId, status, error });
      }
      return;
    }

    // Reject path: delete the record + the feed message + best-effort R2 cleanup.
    let deleted: Awaited<ReturnType<AppServices["submissionService"]["deletePending"]>>;
    try {
      deleted = await this.services.submissionService.deletePending({
        guildId,
        submissionId,
      });
    } catch (error) {
      const message = error instanceof AppError ? error.message : "Failed to reject submission.";
      await respondWithError(message);
      return;
    }

    console.info("Submission rejected via feed channel", {
      submissionId,
      rejecterUserId: interaction.user.id,
      rejecterUsername: interaction.user.username,
    });

    if (deleted.imageKey && this.storageService.isConfigured) {
      await this.storageService.delete(deleted.imageKey).catch(() => {});
    }

    await interaction.message?.delete().catch((error: unknown) => {
      console.error("Failed to delete submission feed message after reject", { submissionId, error });
    });

    await interaction.editReply({
      content: `Rejected submission \`${submissionId.slice(0, 8)}\`. The student can resubmit.`,
    });
  }

  private rememberPendingSubmissionReplacement(payload: Omit<PendingSubmissionReplacement, "createdAt">) {
    const now = Date.now();
    for (const [token, pending] of this.pendingSubmissionReplacements) {
      if (now - pending.createdAt > 15 * 60 * 1000) {
        this.pendingSubmissionReplacements.delete(token);
      }
    }

    const token = randomUUID().replace(/-/g, "").slice(0, 18);
    this.pendingSubmissionReplacements.set(token, { ...payload, createdAt: now });
    return token;
  }

  private async promptSubmissionReplacement(
    reply: (payload: {
      content: string;
      components: ActionRowBuilder<ButtonBuilder>[];
    }) => Promise<unknown>,
    payload: Omit<PendingSubmissionReplacement, "createdAt">,
    assignmentTitle: string,
  ) {
    const token = this.rememberPendingSubmissionReplacement(payload);
    await reply({
      content: `You already have a pending submission for **${assignmentTitle}**. Replace your last submission? The old one will be lost.`,
      components: [this.buildSubmissionReplaceRow(token)],
    });
  }

  private async submitPreparedReplacement(payload: PendingSubmissionReplacement) {
    const result = await this.services.submissionService.createOrReplace({
      guildId: payload.guildId,
      assignmentId: payload.assignmentId,
      participantId: payload.participantId,
      text: payload.text,
      imageUrl: payload.imageUrl,
      imageKey: payload.imageKey,
    });

    if (
      result.replaced &&
      result.previousImageKey &&
      result.previousImageKey !== payload.imageKey &&
      this.storageService.isConfigured
    ) {
      await this.storageService.delete(result.previousImageKey).catch(() => {});
    }

    if (result.replaced && result.previousFeedChannelId && result.previousFeedMessageId) {
      await this.deleteSubmissionFeedMessage({
        channelId: result.previousFeedChannelId,
        messageId: result.previousFeedMessageId,
      });
    }

    await this.broadcastSubmissionToFeed({
      guildId: payload.guildId,
      submissionId: result.submission.id,
      studentUserId: payload.userId,
      studentDisplay: payload.studentDisplay,
      assignmentTitle: result.submission.assignment.title,
      groupName: result.submission.group?.displayName ?? "",
      text: payload.text,
      imageUrl: result.submission.imageUrl,
    });

    return result;
  }

  private async handleSubmissionReplacementButton(
    interaction: ButtonInteraction,
    action: "replace" | "keep",
    token: string,
  ) {
    const pending = this.pendingSubmissionReplacements.get(token);
    if (!pending) {
      await interaction.reply({
        content: "That replacement confirmation has expired. Run /submit again.",
        ephemeral: true,
      });
      return;
    }

    if (pending.userId !== interaction.user.id) {
      await interaction.reply({
        content: "Only the person who started this submission can confirm replacement.",
        ephemeral: true,
      });
      return;
    }

    this.pendingSubmissionReplacements.delete(token);

    if (action === "keep") {
      await interaction.update({
        content: "Kept your existing submission. Nothing was replaced.",
        components: [],
      });
      return;
    }

    await interaction.deferUpdate();
    try {
      const result = await this.submitPreparedReplacement(pending);
      await interaction.editReply({
        content: "Submission replacement confirmed.",
        components: [],
      });
      await interaction.followUp({
        content: this.buildSubmissionReceiptContent({
          action: "updated",
          assignmentTitle: result.submission.assignment.title,
          groupName: result.submission.group?.displayName,
          studentUserId: interaction.user.id,
        }),
        allowedMentions: this.buildStudentAllowedMentions(interaction.user.id),
      });
    } catch (error) {
      const message = error instanceof AppError ? error.message : "Something went wrong replacing your submission.";
      await interaction.editReply({ content: message, components: [] }).catch(() => {});
    }
  }

  private async assertCanManageSubmissions(
    guildId: string,
    member: GuildMember | null,
    roleIds: string[],
    config?: Pick<GuildConfig, "mentorRoleIds">,
  ) {
    if (!member) {
      throw new AppError("This command is only available to configured reviewer roles.", 403);
    }

    if (
      member.permissions.has(PermissionFlagsBits.Administrator) ||
      member.permissions.has(PermissionFlagsBits.ManageGuild)
    ) {
      return;
    }

    const settings = config ?? await this.services.configService.getOrCreate(guildId);
    if (roleIds.some((roleId) => settings.mentorRoleIds.includes(roleId))) {
      return;
    }

    const capabilities = await this.services.roleCapabilityService.listForRoleIds(guildId, roleIds);
    const resolved = resolveCapabilities(capabilities);
    const canManageSubmissions = resolved.canManageDashboard || resolved.canAward || resolved.canDeduct;

    if (!canManageSubmissions) {
      throw new AppError("This command is only available to configured reviewer roles.", 403);
    }
  }

  private async assertCanManageGoFundMe(guildId: string, member: GuildMember | null, roleIds: string[]) {
    if (!member) {
      throw new AppError("Only admins can set the GoFundMe goal.", 403);
    }

    if (
      member.permissions.has(PermissionFlagsBits.Administrator) ||
      member.permissions.has(PermissionFlagsBits.ManageGuild)
    ) {
      return;
    }

    const capabilities = await this.services.roleCapabilityService.listForRoleIds(guildId, roleIds);
    const resolved = resolveCapabilities(capabilities);
    if (!resolved.canManageDashboard) {
      throw new AppError("Only admins can set the GoFundMe goal.", 403);
    }
  }

  private async canBypassActionCooldown(guildId: string, member: GuildMember | null, roleIds: string[]) {
    if (!member) {
      return false;
    }

    const hasPermission = (permission: bigint) => member.permissions?.has(permission) ?? false;

    if (
      hasPermission(PermissionFlagsBits.Administrator) ||
      hasPermission(PermissionFlagsBits.ManageGuild)
    ) {
      return true;
    }

    const capabilities = await this.services.roleCapabilityService.listForRoleIds(guildId, roleIds);
    const resolved = resolveCapabilities(capabilities);
    return resolved.canManageDashboard;
  }

  private resolveRoleActionCooldownSeconds(params: {
    capabilities: Awaited<ReturnType<AppServices["roleCapabilityService"]["listForRoleIds"]>>;
    isDeduction: boolean;
  }) {
    const matchingCooldowns = params.capabilities
      .filter((capability) => (params.isDeduction ? capability.canDeduct : capability.canAward))
      .map((capability) => capability.actionCooldownSeconds ?? DEFAULT_ROLE_ACTION_COOLDOWN_SECONDS);

    if (matchingCooldowns.length === 0) {
      return null;
    }

    return Math.min(...matchingCooldowns);
  }

  private async enforceAwardCommandCooldown(
    params: {
      guildId: string;
      member: GuildMember | null;
      roleIds: string[];
      userId: string;
      isDeduction: boolean;
    },
  ) {
    if (await this.canBypassActionCooldown(params.guildId, params.member, params.roleIds)) {
      return null;
    }

    const capabilities = await this.services.roleCapabilityService.listForRoleIds(params.guildId, params.roleIds);
    const cooldownSeconds = this.resolveRoleActionCooldownSeconds({
      capabilities,
      isDeduction: params.isDeduction,
    });
    if (cooldownSeconds === null || cooldownSeconds <= 0) {
      return null;
    }

    const actionKind = params.isDeduction ? "deduct" : "award";
    const cooldownKey = `${params.guildId}:${params.userId}:${actionKind}`;
    const now = Date.now();
    const previous = this.actionCooldowns.get(cooldownKey);
    const cooldownMs = cooldownSeconds * 1000;

    if (previous && now - previous.seenAt < cooldownMs) {
      const remainingSeconds = Math.max(1, Math.ceil((cooldownMs - (now - previous.seenAt)) / 1000));
      throw new AppError(`Wait ${remainingSeconds}s before using another ${actionKind} command.`, 429);
    }

    this.actionCooldowns.set(cooldownKey, { seenAt: now });

    return () => {
      if (previous) {
        this.actionCooldowns.set(cooldownKey, previous);
      } else {
        this.actionCooldowns.delete(cooldownKey);
      }
    };
  }

  private checkBettingCooldown(
    guildId: string,
    userId: string,
    cooldownSeconds: number,
  ): string | null {
    if (cooldownSeconds <= 0) {
      return null;
    }

    const key = `${guildId}:${userId}:bet`;
    const entry = this.bettingCooldowns.get(key);
    if (!entry) {
      return null;
    }

    const now = Date.now();
    const cooldownMs = cooldownSeconds * 1000;
    const elapsed = now - entry.lastBetAt;
    if (elapsed >= cooldownMs) {
      return null;
    }

    const offenses = entry.offenses + 1;
    this.bettingCooldowns.set(key, { lastBetAt: entry.lastBetAt, offenses });

    const remaining = this.formatDuration(Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000)));
    return this.buildBettingRebuke(offenses, remaining);
  }

  private recordBetPlaced(guildId: string, userId: string, cooldownSeconds: number) {
    if (cooldownSeconds <= 0) {
      return;
    }
    const key = `${guildId}:${userId}:bet`;
    this.bettingCooldowns.set(key, { lastBetAt: Date.now(), offenses: 0 });
  }

  private buildBettingRebuke(offenses: number, remaining: string): string {
    switch (offenses) {
      case 1:
        return `🛑 OK hang on. ${remaining} more before you can bet. Go touch some grass.`;
      case 2:
        return `😅 Still ${remaining} to go. Wait a bit OK.`;
      case 3:
        return `🚧 ${remaining} more. Go find a proper hobby.`;
      case 4:
        return `🧠 Another ${remaining}. This isn't a cry for points... it's a cry for help.`;
      default:
        return `⛔ ${remaining}. I'm calling security. You need help.`;
    }
  }

  private formatDuration(seconds: number): string {
    if (seconds < 60) {
      return `${seconds}s`;
    }
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    return remainder === 0 ? `${minutes}m` : `${minutes}m ${remainder}s`;
  }

  private resolveActiveAssignment(assignments: ActiveAssignment[], identifier: string): AssignmentLookupResult {
    const value = identifier.trim();
    if (!value) {
      return { kind: "missing" };
    }

    const exactIdMatch = assignments.find((assignment) => assignment.id === value);
    if (exactIdMatch) {
      return { kind: "resolved", assignment: exactIdMatch };
    }

    const titleMatches = assignments.filter((assignment) => assignment.title.toLowerCase() === value.toLowerCase());
    if (titleMatches.length === 1) {
      return { kind: "resolved", assignment: titleMatches[0]! };
    }
    if (titleMatches.length > 1) {
      return { kind: "ambiguous", matches: titleMatches };
    }

    const idPrefixMatches = assignments.filter((assignment) => assignment.id.startsWith(value));
    if (idPrefixMatches.length === 1) {
      return { kind: "resolved", assignment: idPrefixMatches[0]! };
    }
    if (idPrefixMatches.length > 1) {
      return { kind: "ambiguous", matches: idPrefixMatches };
    }

    return { kind: "missing" };
  }

  private formatAssignmentChoices(assignments: ActiveAssignment[]) {
    return assignments.length > 0
      ? assignments.map((assignment) => `"${assignment.title}" [${assignment.id}]`).join(", ")
      : "none";
  }

  private formatAssignmentChoiceCards(assignments: ActiveAssignment[]) {
    if (assignments.length === 0) {
      return "No active assignments are open right now.";
    }

    const visibleAssignments = this.sortAssignmentsRecentFirst(assignments).slice(0, PAGINATION_PAGE_SIZE);
    const assignmentLines = visibleAssignments.map((assignment, index) => {
      const rank = `#${index + 1}`;
      return `${rank} **${escapeMarkdown(assignment.title)}**\nID \`${assignment.id}\``;
    });

    if (assignments.length > visibleAssignments.length) {
      assignmentLines.push(`+${assignments.length - visibleAssignments.length} more. Use /assignments to browse the full list.`);
    }

    return this.truncateText(assignmentLines.join("\n\n"), ASSIGNMENT_CHOICE_FIELD_VALUE_MAX);
  }

  private buildMissingAssignmentEmbed(identifier: string, assignments: ActiveAssignment[]) {
    const trimmedIdentifier = identifier.trim();
    const escapedIdentifier = this.truncateText(
      escapeMarkdown(trimmedIdentifier),
      MISSING_ASSIGNMENT_IDENTIFIER_MAX,
    );
    const description = trimmedIdentifier
      ? `No active assignment matches **${escapedIdentifier}**.`
      : "Please include an active assignment name or ID.";

    const fields: { name: string; value: string; inline: boolean }[] = [
      {
        name: assignments.length > 0 ? "Available assignments" : "Active assignments",
        value: this.formatAssignmentChoiceCards(assignments),
        inline: false,
      },
    ];

    if (assignments.length > 0) {
      fields.push({
        name: "Assignments tracked",
        value: `${assignments.length}`,
        inline: true,
      });
    }

    return new EmbedBuilder()
      .setColor(FORBES_EMBED_COLOUR)
      .setTitle("Assignment Not Found")
      .setDescription(description)
      .addFields(fields)
      .setFooter({ text: "Copy an ID into /submit if titles are similar." });
  }

  private sortAssignmentsRecentFirst(assignments: ActiveAssignment[]) {
    return [...assignments].sort((a, b) => {
      const bTime = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      const aTime = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      if (bTime !== aTime) return bTime - aTime;
      return (b.sortOrder ?? 0) - (a.sortOrder ?? 0);
    });
  }

  private formatAssignmentRewards(assignment: ActiveAssignment, config: GuildConfig) {
    const baseParts: string[] = [];
    if (assignment.basePointsReward > 0) {
      baseParts.push(this.formatPointsAmount(assignment.basePointsReward, config));
    }
    if (assignment.baseCurrencyReward > 0) {
      baseParts.push(this.formatCurrencyAmount(assignment.baseCurrencyReward, config));
    }

    const bonusParts: string[] = [];
    if (assignment.bonusPointsReward > 0) {
      bonusParts.push(this.formatPointsAmount(assignment.bonusPointsReward, config));
    }
    if (assignment.bonusCurrencyReward > 0) {
      bonusParts.push(this.formatCurrencyAmount(assignment.bonusCurrencyReward, config));
    }

    const parts: string[] = [];
    if (baseParts.length > 0) {
      parts.push(`Reward ${baseParts.join(" + ")}`);
    }
    if (bonusParts.length > 0) {
      parts.push(`Outstanding +${bonusParts.join(" + ")}`);
    }
    return parts.length > 0 ? parts.join(" · ") : "No reward configured";
  }

  private formatAssignmentLine(
    assignment: ActiveAssignment,
    config: GuildConfig,
    submittedAssignmentIds: Set<string>,
  ) {
    const meta = [
      submittedAssignmentIds.has(assignment.id) ? "✅ Submitted" : "Not submitted",
      this.formatAssignmentRewards(assignment, config),
    ];
    if (assignment.deadline) {
      const deadlineSeconds = Math.floor(new Date(assignment.deadline).getTime() / 1000);
      meta.push(`Due <t:${deadlineSeconds}:R>`);
    }
    if (typeof assignment.submissionCount === "number") {
      meta.push(`${assignment.submissionCount} submitted`);
    }

    const description = assignment.description.trim();
    const clippedDescription = description.length > 180 ? `${description.slice(0, 177)}...` : description;
    return [
      clippedDescription,
      meta.join(" · "),
      `ID \`${assignment.id}\``,
    ]
      .filter(Boolean)
      .join("\n");
  }

  private normalizeSubmissionLink(value: string | null) {
    const trimmed = value?.trim();
    if (!trimmed) {
      return "";
    }

    try {
      const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
      const url = new URL(candidate);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("unsupported protocol");
      }
      return url.toString();
    } catch {
      throw new AppError("Link must be a valid http or https URL, for example code.tk.sg.", 400);
    }
  }

  private buildSubmissionText(note: string, link: string) {
    const parts: string[] = [];
    const trimmedNote = note.trim();
    if (trimmedNote) {
      parts.push(trimmedNote);
    }
    if (link) {
      parts.push(`Link: ${link}`);
    }
    return parts.join("\n\n");
  }

  private isSupportedSubmissionAttachment(contentType: string | null | undefined) {
    return contentType?.startsWith("image/") || contentType?.startsWith("video/");
  }

  private formatGroupPurchaseProgress(approvalsCount: number, threshold: number) {
    return `${approvalsCount}/${threshold} approval${threshold === 1 ? "" : "s"}`;
  }

  private formatGoFundMeProgressBar(progress: number) {
    const clampedProgress = Math.max(0, Math.min(1, progress));
    const filled = Math.max(0, Math.min(GOFUNDME_BAR_SEGMENTS, Math.round(clampedProgress * GOFUNDME_BAR_SEGMENTS)));
    return Array.from({ length: GOFUNDME_BAR_SEGMENTS }, (_, index) => {
      if (index >= filled) return "⬛";
      const segmentProgress = (index + 1) / GOFUNDME_BAR_SEGMENTS;
      if (segmentProgress <= 0.2) return "🟥";
      if (segmentProgress <= 0.4) return "🟧";
      if (segmentProgress <= 0.6) return "🟨";
      return "🟩";
    }).join("");
  }

  private async buildGoFundMeEmbed(
    summary: NonNullable<Awaited<ReturnType<AppServices["goFundMeService"]["getActiveSummary"]>>>,
    config: GuildConfig,
    guild?: ChatInputCommandInteraction["guild"] | null,
  ) {
    const percent = Math.floor(summary.progress * 100);
    const remaining = Math.max(0, summary.goalPoints - summary.donatedPoints);
    const title = await this.formatGoFundMeTitle(summary.title, guild);
    const recent = summary.recentDonations
      .map((donation) => {
        const donor = this.formatUserReference(
          donation.createdByUserId,
          donation.createdByUsername ?? donation.participant.discordUsername ?? donation.participant.indexId,
        );
        return `${donor} · ${this.formatCurrencyAmount(donation.amount, config)} from ${this.formatGroupReference(donation.group)}`;
      })
      .join("\n");

    const embed = new EmbedBuilder()
      .setColor(GOFUNDME_EMBED_COLOUR)
      .setTitle(`GoFundMe: ${title}`)
      .setDescription(
        [
          this.formatGoFundMeProgressBar(summary.progress),
          `**${this.formatCurrencyAmount(summary.donatedPoints, config)} / ${this.formatCurrencyAmount(summary.goalPoints, config)}** (${percent}%)`,
        ].join("\n"),
      )
      .addFields(
        { name: "Donations", value: `${summary.donationCount}`, inline: true },
        { name: "Still needed", value: this.formatCurrencyAmount(remaining, config), inline: true },
      )
      .setFooter({ text: `Donate with /gofundme donate. Personal ${config.currencyName} are deducted from your wallet.` });

    if (recent) {
      embed.addFields({ name: "Recent donations", value: this.truncateText(recent, 1024), inline: false });
    }

    return embed;
  }

  private async formatGoFundMeTitle(title: string, guild?: ChatInputCommandInteraction["guild"] | null) {
    const userIds = Array.from(new Set(Array.from(title.matchAll(USER_MENTION_TOKEN_PATTERN), (match) => match[1])));
    if (!guild || userIds.length === 0) {
      return title;
    }

    const displayNames = new Map<string, string>();
    await Promise.all(
      userIds.map(async (userId) => {
        try {
          const member = await guild.members.fetch(userId);
          displayNames.set(userId, member.displayName);
        } catch {
          // Leave unresolved mentions untouched so staff can still see the original target.
        }
      }),
    );

    return title.replace(USER_MENTION_TOKEN_PATTERN, (token, userId: string) => displayNames.get(userId) ?? token);
  }

  private async buildGoFundMeLeaderboardEmbed(
    leaderboard: GoFundMeLeaderboard,
    config: GuildConfig,
    guild?: ChatInputCommandInteraction["guild"] | null,
  ) {
    const title = await this.formatGoFundMeTitle(leaderboard.campaign.title, guild);
    const displayNames = await this.resolveParticipantDisplayNames(
      guild ?? null,
      leaderboard.entries.map((entry) => entry.participant),
    );
    const standings = leaderboard.entries
      .map((entry) => {
        const displayName = this.formatParticipantReference(
          entry.participant,
          displayNames.get(entry.participant.id) ?? entry.participant.discordUsername ?? entry.participant.indexId,
        );
        const donationLabel = entry.donationCount === 1 ? "donation" : "donations";
        return [
          `${this.formatRankMarker(entry.rank - 1)} **${displayName}**`,
          `${this.formatCurrencyAmount(entry.totalDonated, config)} · ${entry.donationCount} ${donationLabel}`,
          this.formatGroupReference(entry.group),
        ].join("\n");
      })
      .join("\n\n");

    const embed = new EmbedBuilder()
      .setColor(GOFUNDME_EMBED_COLOUR)
      .setTitle(`GoFundMe Donor Leaderboard: ${title}`)
      .setDescription(standings || "No donations yet.")
      .addFields(
        { name: "Top donors", value: `${leaderboard.entries.length}`, inline: true },
        { name: "Total donated", value: this.formatCurrencyAmount(leaderboard.donatedPoints, config), inline: true },
        { name: "Goal", value: this.formatCurrencyAmount(leaderboard.campaign.goalPoints, config), inline: true },
      )
      .setFooter({ text: "Ranked by personal wallet points donated to the active GoFundMe campaign." });

    return embed;
  }

  private formatUserReference(discordUserId: string | null | undefined, fallbackLabel: string) {
    return discordUserId ? `<@${discordUserId}>` : fallbackLabel;
  }

  private formatGroupReference(group: { roleId?: string | null; displayName: string } | null | undefined) {
    if (!group) {
      return "No group";
    }
    return group.roleId ? `<@&${group.roleId}>` : group.displayName;
  }

  private formatParticipantReference(
    participant: {
      discordUserId?: string | null;
      discordUsername?: string | null;
      indexId: string;
    },
    fallbackLabel?: string,
  ) {
    return this.formatUserReference(
      participant.discordUserId,
      fallbackLabel ?? participant.discordUsername ?? participant.indexId,
    );
  }

  private buildSubmissionReceiptContent(params: {
    action: "received" | "updated";
    assignmentTitle: string;
    groupName: string | null | undefined;
    studentUserId: string;
  }) {
    const actionLabel = params.action === "updated" ? "Submission updated" : "Submission received";
    return `<@${params.studentUserId}> ${actionLabel} for **${params.assignmentTitle}** (${params.groupName ?? "your group"}). It will be reviewed by an admin.`;
  }

  private buildStudentAllowedMentions(studentUserId: string) {
    return { parse: [], users: isDiscordSnowflake(studentUserId) ? [studentUserId] : [] };
  }

  private async sendSubmissionReceiptToChannel(
    channel: ChatInputCommandInteraction["channel"],
    params: {
      action: "received" | "updated";
      assignmentTitle: string;
      groupName: string | null | undefined;
      studentUserId: string;
    },
  ) {
    if (!channel?.isTextBased()) {
      throw new AppError("Submission saved, but I could not post the public channel receipt.", 503);
    }

    await (channel as GuildTextBasedChannel).send({
      content: this.buildSubmissionReceiptContent(params),
      allowedMentions: this.buildStudentAllowedMentions(params.studentUserId),
    });
  }

  private formatRankMarker(index: number) {
    switch (index) {
      case 0:
        return "🥇";
      case 1:
        return "🥈";
      case 2:
        return "🥉";
      default:
        return `#${index + 1}`;
    }
  }

  private buildGroupLeaderboardEmbed(
    leaderboard: GroupLeaderboardEntry[],
    config: GuildConfig,
    paged: ReturnType<typeof paginateArray<GroupLeaderboardEntry>>,
  ) {
    const totalPoints = leaderboard.reduce((sum, group) => sum + group.pointsBalance, 0);
    const onFirstPage = paged.clampedPage === 1;
    const featuredCount = onFirstPage ? Math.min(LEADERBOARD_FEATURED_COUNT, paged.slice.length) : 0;
    const featuredGroups = paged.slice.slice(0, featuredCount);
    const compactGroups = paged.slice.slice(featuredCount);
    const standings = featuredGroups
      .map(
        (group, index) =>
          `${this.formatRankMarker(index)} **${group.displayName}**\n${this.formatPointsAmount(group.pointsBalance, config)}`,
      )
      .join("\n\n");
    const compactStandings = compactGroups
      .map((group, index) => {
        const rank = paged.startIndex + featuredCount + index + 1;
        return `#${rank} **${group.displayName}** · ${this.formatPointsAmount(group.pointsBalance, config)}`;
      })
      .join("\n");
    const fields: { name: string; value: string; inline: boolean }[] = [];
    if (standings) fields.push({ name: "Standings", value: standings, inline: false });
    if (compactStandings)
      fields.push({ name: onFirstPage ? "Also ranked" : "Standings", value: compactStandings, inline: false });
    fields.push({ name: "Groups", value: `${leaderboard.length}`, inline: true });
    fields.push({ name: "Total in play", value: this.formatPointsAmount(totalPoints, config), inline: true });
    if (paged.totalPages > 1) {
      fields.push({ name: "Page", value: `${paged.clampedPage}/${paged.totalPages}`, inline: true });
    }

    const embed = new EmbedBuilder()
      .setColor(GROUP_LEADERBOARD_COLOUR)
      .setTitle("Group Leaderboard")
      .setDescription(
        `${leaderboard.length} group${leaderboard.length === 1 ? "" : "s"} ranked by shared ${config.pointsName}.`,
      )
      .addFields(fields)
      .setFooter({ text: `Shared ${config.pointsName} drive the public board and /buy group.` });
    return embed;
  }

  private async resolveParticipantDisplayNames(guild: ChatInputCommandInteraction["guild"] | null, participants: ParticipantDisplayEntry[]) {
    const fallbackEntries = participants.map((participant) => [
      participant.id,
      participant.discordUsername ?? participant.indexId,
    ] as const);
    if (!guild) {
      return new Map(fallbackEntries);
    }

    const resolvedEntries = await Promise.all(
      participants.map(async (participant) => {
        const member = participant.discordUserId
          ? await guild.members.fetch(participant.discordUserId).catch(() => null)
          : null;
        return [
          participant.id,
          member?.displayName || member?.user?.globalName || participant.discordUsername || participant.indexId,
        ] as const;
      }),
    );

    return new Map(resolvedEntries);
  }

  private buildForbesEmbed(
    leaderboard: CurrencyLeaderboardEntry[],
    displayNames: Map<string, string>,
    config: GuildConfig,
    paged: ReturnType<typeof paginateArray<CurrencyLeaderboardEntry>>,
  ) {
    const totalCurrency = leaderboard.reduce((sum, participant) => sum + participant.currencyBalance, 0);
    const onFirstPage = paged.clampedPage === 1;
    const featuredCount = onFirstPage ? Math.min(LEADERBOARD_FEATURED_COUNT, paged.slice.length) : 0;
    const featuredParticipants = paged.slice.slice(0, featuredCount);
    const compactParticipants = paged.slice.slice(featuredCount);
    const standings = featuredParticipants
      .map((participant, index) => {
        const displayName = this.formatParticipantReference(
          participant,
          displayNames.get(participant.id) ?? participant.discordUsername ?? participant.indexId,
        );
        return `${this.formatRankMarker(index)} **${displayName}**\n${this.formatCurrencyAmount(participant.currencyBalance, config)}`;
      })
      .join("\n\n");
    const compactStandings = compactParticipants
      .map((participant, index) => {
        const displayName = this.formatParticipantReference(
          participant,
          displayNames.get(participant.id) ?? participant.discordUsername ?? participant.indexId,
        );
        const rank = paged.startIndex + featuredCount + index + 1;
        return `#${rank} **${displayName}** · ${this.formatCurrencyAmount(participant.currencyBalance, config)}`;
      })
      .join("\n");
    const fields: { name: string; value: string; inline: boolean }[] = [];
    if (standings) fields.push({ name: "Standings", value: standings, inline: false });
    if (compactStandings)
      fields.push({ name: onFirstPage ? "Also ranked" : "Standings", value: compactStandings, inline: false });
    fields.push({ name: "Wallets tracked", value: `${leaderboard.length}`, inline: true });
    fields.push({ name: "Total held", value: this.formatCurrencyAmount(totalCurrency, config), inline: true });
    if (paged.totalPages > 1) {
      fields.push({ name: "Page", value: `${paged.clampedPage}/${paged.totalPages}`, inline: true });
    }

    const embed = new EmbedBuilder()
      .setColor(FORBES_EMBED_COLOUR)
      .setTitle("Forbes Wallet Board")
      .setDescription(
        `${leaderboard.length} participant${leaderboard.length === 1 ? "" : "s"} ranked by wallet ${config.currencyName}.`,
      )
      .addFields(fields)
      .setFooter({ text: "Server display names are shown when Discord can resolve them." });
    return embed;
  }

  private buildAssignmentsEmbed(
    assignments: ActiveAssignment[],
    config: GuildConfig,
    paged: ReturnType<typeof paginateArray<ActiveAssignment>>,
    submittedAssignmentIds: Set<string>,
  ) {
    const fields = paged.slice.map((assignment) => ({
      name: `📝 ${escapeMarkdown(assignment.title)}`,
      value: this.formatAssignmentLine(assignment, config, submittedAssignmentIds),
      inline: false,
    }));
    const footerParts = ["Use /submit with a note, link, image, or video"];
    if (paged.totalPages > 1) {
      footerParts.push(`page ${paged.clampedPage}/${paged.totalPages}`);
    }

    return new EmbedBuilder()
      .setColor(ASSIGNMENTS_EMBED_COLOUR)
      .setTitle("Active Assignments")
      .setDescription(
        `${assignments.length} active assignment${assignments.length === 1 ? "" : "s"}, newest first.`,
      )
      .addFields(fields)
      .setFooter({ text: footerParts.join(" · ") });
  }

  private formatStoreLine(item: ShopListItem, priceLabel: string) {
    const emoji = item.emoji ? `${item.emoji} ` : "";
    const parts = [`${emoji}**${item.name}**`, priceLabel];
    if (item.stock !== null) {
      parts.push(item.stock > 0 ? `${item.stock} left` : "sold out");
    }
    return `• ${parts.join(" · ")}`;
  }

  private formatInventoryStatus(status: UserRedemption["status"]) {
    switch (status) {
      case "FULFILLED":
        return "✅ Fulfilled";
      case "PENDING":
        return "📦 Pending fulfilment";
      case "AWAITING_APPROVAL":
        return "⏳ Awaiting approval";
      case "CANCELED":
        return "🚫 Canceled";
      default:
        return status;
    }
  }

  private formatInventoryLine(redemption: UserRedemption, config: GuildConfig) {
    const emoji = redemption.shopItem.emoji ? `${redemption.shopItem.emoji} ` : "";
    const unitLabel =
      redemption.purchaseMode === "GROUP"
        ? this.formatPointsAmount(redemption.totalCost.toString(), config)
        : this.formatCurrencyAmount(redemption.totalCost.toString(), config);
    const timestamp = Math.floor(new Date(redemption.createdAt).getTime() / 1000);
    const quantityLabel = redemption.quantity > 1 ? ` ×${redemption.quantity}` : "";
    const lines = [
      `${emoji}**${redemption.shopItem.name}**${quantityLabel}`,
      `${this.formatInventoryStatus(redemption.status)} · ${unitLabel} · <t:${timestamp}:R>`,
    ];
    return lines.join("\n");
  }

  private buildInventoryEmbed(params: {
    redemptions: UserRedemption[];
    config: GuildConfig;
    displayName: string;
    audience: InventoryAudience;
    paged: ReturnType<typeof paginateArray<UserRedemption>>;
  }) {
    const { redemptions, config, displayName, audience, paged } = params;
    const fulfilled = redemptions.filter((redemption) => redemption.status === "FULFILLED");
    const totalItems = fulfilled.reduce((sum, redemption) => sum + redemption.quantity, 0);
    const pendingCount = redemptions.filter(
      (redemption) => redemption.status === "PENDING" || redemption.status === "AWAITING_APPROVAL",
    ).length;

    const titleSuffix = audience === "personal" ? "personal inventory" : "group purchases";
    const emptyHint =
      audience === "personal"
        ? "Nothing yet — try `/store personal` to see what's for sale."
        : "No group purchases yet — try `/store group` to see what's for sale.";
    const description =
      redemptions.length === 0
        ? emptyHint
        : paged.slice
            .map((redemption) => `• ${this.formatInventoryLine(redemption, config)}`)
            .join("\n\n");

    const footerParts = [
      `${totalItems} item${totalItems === 1 ? "" : "s"} fulfilled`,
      `${pendingCount} in progress`,
    ];
    if (paged.totalPages > 1) {
      footerParts.push(`page ${paged.clampedPage}/${paged.totalPages}`);
    }

    return new EmbedBuilder()
      .setColor(INVENTORY_EMBED_COLOUR)
      .setTitle(`${displayName}'s ${titleSuffix}`)
      .setDescription(description)
      .setFooter({ text: footerParts.join(" · ") });
  }

  private buildStoreEmbed(params: {
    config: GuildConfig;
    audience: StoreAudience;
    totalItems: number;
    paged: ReturnType<typeof paginateArray<ShopListItem>>;
  }) {
    const { config, audience, totalItems, paged } = params;
    const priceFormatter = (item: ShopListItem) => this.formatPointsAmount(item.cost.toString(), config);
    const title = audience === "group" ? "Group store" : "Personal store";
    const headline =
      audience === "group"
        ? `Items buyable with shared ${config.pointsName}.`
        : `Personal shop purchases are no longer available. Use /store group for shared ${config.pointsName} items.`;
    const description =
      totalItems === 0
        ? audience === "group"
          ? "No group-purchase items are available right now."
          : "No personal items are available right now."
        : paged.slice.map((item) => this.formatStoreLine(item, priceFormatter(item))).join("\n");

    const fields = [{ name: "Items available", value: `${totalItems}`, inline: true }];
    if (paged.totalPages > 1) {
      fields.push({ name: "Page", value: `${paged.clampedPage}/${paged.totalPages}`, inline: true });
    }

    const footer =
      audience === "group"
        ? `/buy group spends shared ${config.pointsName} · /donate converts currency into points.`
        : `/buy group spends shared ${config.pointsName} · /donate converts currency into points.`;

    return new EmbedBuilder()
      .setColor(STORE_EMBED_COLOUR)
      .setTitle(title)
      .setDescription(`${headline}\n\n${description}`)
      .addFields(fields)
      .setFooter({ text: footer });
  }

  private async enforceChannelGuard(params: {
    guildId: string;
    interaction: ChatInputCommandInteraction;
    activity: GuardedActivity;
    participantId: string | null;
    config: GuildConfig;
  }): Promise<boolean> {
    const result = await this.services.channelGuardService.check({
      guildId: params.guildId,
      config: params.config,
      activity: params.activity,
      channelId: params.interaction.channelId ?? null,
      participantId: params.participantId,
      actorUserId: params.interaction.user.id,
      actorUsername: params.interaction.user.username,
      currencyName: params.config.currencyName,
      currencySymbol: params.config.currencySymbol,
    });
    if (result.ok) return true;
    const publicContent = `<@${params.interaction.user.id}> ${result.message}`;
    const allowedMentions = { users: [params.interaction.user.id] };
    if (params.interaction.deferred && !params.interaction.replied) {
      // Settle the private original before sending a separate public notice.
      await params.interaction.editReply({ content: result.message });
    }
    if (params.interaction.replied || params.interaction.deferred) {
      await params.interaction
        .followUp({ content: publicContent, allowedMentions })
        .catch(() => undefined);
    } else {
      await params.interaction
        .reply({ content: publicContent, allowedMentions })
        .catch(() => undefined);
    }
    return false;
  }

  private async resolveActiveParticipant(params: {
    guildId: string;
    discordUserId: string;
    discordUsername?: string;
    roleIds: string[];
  }) {
    const group = await this.services.groupService.resolveGroupFromRoleIds(params.guildId, params.roleIds);
    const participant = await this.services.participantService.ensureForGroup({
      guildId: params.guildId,
      discordUserId: params.discordUserId,
      discordUsername: params.discordUsername,
      groupId: group.id,
    });

    return {
      group,
      participant,
    };
  }

  /**
   * Resolve a participant for wallet-only commands. Members who are not mapped
   * to a group can still use their personal wallet when group-less earning is
   * enabled; otherwise this falls back to the strict group-required behaviour.
   */
  private async resolveWalletParticipant(params: {
    guildId: string;
    discordUserId: string;
    discordUsername?: string;
    roleIds: string[];
  }) {
    const group = await this.services.groupService.findGroupFromRoleIds(params.guildId, params.roleIds);

    if (!group && !(await this.isGrouplessEarner(params.guildId, params.roleIds))) {
      throw new AppError("You are not mapped to an active group.", 403);
    }

    const participant = await this.services.participantService.ensureParticipant({
      guildId: params.guildId,
      discordUserId: params.discordUserId,
      discordUsername: params.discordUsername,
      groupId: group?.id ?? null,
    });

    return {
      group,
      participant,
    };
  }

  /**
   * A member earns as group-less only when the toggle is on AND they are not
   * mapped to any group role. A member whose mapped group is non-awardable or
   * inactive is intentionally blocked, not treated as group-less, so disabling a
   * group's awards still stops its members from earning.
   */
  private async isGrouplessEarner(guildId: string, roleIds: string[], config?: GuildConfig) {
    const resolvedConfig = config ?? (await this.services.configService.getOrCreate(guildId));
    if (!resolvedConfig.allowGrouplessEarning) {
      return false;
    }
    return !(await this.services.groupService.hasGroupRole(guildId, roleIds));
  }

  private async getEligibleGroupMembers(params: {
    guildId?: string;
    groupId: string;
    roleId: string;
    guild: ChatInputCommandInteraction["guild"];
    prefetchedMembers?: GuildMemberCollection;
  }) {
    const guild = params.guild;
    if (!guild) {
      return [];
    }
    const guildId = params.guildId ?? guild.id;

    const members = params.prefetchedMembers ?? (await guild.members.fetch());
    const candidates = Array.from(members.values()).filter(
      (candidate) => !candidate.user.bot && candidate.roles.cache.has(params.roleId),
    );

    if (candidates.length === 0) {
      return [];
    }

    // Resolve every candidate's group in one batched read instead of one query
    // per member. Role order is preserved (highest Discord rawPosition first) so
    // each member still resolves to their top-priority active awardable group.
    // The result array is aligned to `candidates`, so we zip by index. A failed
    // read must fail the command: treating it as "no eligible members" made
    // /award currencygroup silently skip that group.
    const resolvedGroups = await this.services.groupService.findGroupsFromOrderedRoles(
      guildId,
      candidates.map((candidate) => ({ orderedRoleIds: this.getOrderedRoleIds(candidate) })),
    );

    return candidates.filter(
      (_candidate, index) => resolvedGroups[index]?.id === params.groupId,
    );
  }

  private async syncGroupParticipantsFromGuild(params: {
    guildId: string;
    groupId: string;
    roleId: string;
    guild: ChatInputCommandInteraction["guild"];
    prefetchedMembers?: GuildMemberCollection;
  }) {
    const guild = params.guild;
    if (!guild) {
      return {
        count: 0,
        discordUserIds: [] as string[],
        participantIds: [] as string[],
      };
    }

    const eligibleMembers = await this.getEligibleGroupMembers(params);

    const participants = await Promise.all(
      eligibleMembers.map((candidate) =>
        this.services.participantService.ensureForGroup({
          guildId: params.guildId,
          discordUserId: candidate.user.id,
          discordUsername: candidate.user.username,
          groupId: params.groupId,
        }),
      ),
    );

    return {
      count: eligibleMembers.length,
      discordUserIds: eligibleMembers.map((member) => member.user.id),
      participantIds: participants.map((participant) => participant.id),
    };
  }

  private async resolveTargetGroups(guildId: string, targets: string) {
    const resolvedGroups = await Promise.all(
      targets
        .split(",")
        .map((segment) => segment.trim())
        .filter(Boolean)
        .map(async (segment) => {
          const group = await this.services.groupService.resolveGroupByIdentifier(guildId, segment);
          if (!group) {
            throw new AppError(`Could not resolve group: ${segment}`, 404);
          }
          return group;
        }),
    );

    return Array.from(new Map(resolvedGroups.map((group) => [group.id, group])).values());
  }

  private async handlePassiveMessage(params: {
    guildId: string;
    memberId: string;
    roleIds: string[];
    userId: string;
    username: string;
    messageId: string;
    content: string;
    channelId: string;
  }) {
    const config = await this.services.configService.getOrCreate(params.guildId);

    // A member without a mapped group can still earn personal currency when the
    // admin toggle is on; group points are simply skipped until they join one.
    // findGroupFromRoleIds returns null only for the genuine no-group case — a
    // real lookup failure propagates and is logged by the caller rather than
    // being silently mistaken for group-less.
    const group = await this.services.groupService.findGroupFromRoleIds(params.guildId, params.roleIds);

    if (!group && !(await this.isGrouplessEarner(params.guildId, params.roleIds, config))) {
      return;
    }

    const participant = await this.services.participantService.ensureParticipant({
      guildId: params.guildId,
      discordUserId: params.userId,
      discordUsername: params.username,
      groupId: group?.id ?? null,
    });

    // Rate-limit passive earning per member, independent of group, so flipping
    // group membership cannot mint a fresh cooldown bucket and double-earn.
    const cooldownKey = `${params.guildId}:${params.memberId}`;
    const now = Date.now();
    const previous = this.passiveCooldowns.get(cooldownKey);
    if (previous && now - previous.seenAt < config.passiveCooldownSeconds * 1000) {
      return;
    }

    const sanctioned = await this.services.sanctionService.getActiveFlags(participant.id);
    if (sanctioned.has("CANNOT_EARN_PASSIVE") || sanctioned.has("CANNOT_RECEIVE_REWARDS")) {
      return;
    }

    const entry = await this.services.economyService.rewardPassiveMessage({
      guildId: params.guildId,
      groupId: group?.id ?? null,
      participantId: participant.id,
      userId: params.userId,
      username: params.username,
      messageId: params.messageId,
      content: params.content,
      channelId: params.channelId,
      config,
    });

    if (entry) {
      this.passiveCooldowns.set(cooldownKey, { seenAt: now });
    }
  }

  private async handleBotReaction(
    reaction: MessageReaction | PartialMessageReaction,
    user: User | PartialUser,
  ) {
    let resolvedReaction: MessageReaction;
    try {
      resolvedReaction = reaction.partial ? await reaction.fetch() : (reaction as MessageReaction);
    } catch {
      return;
    }

    const message = resolvedReaction.message;
    const guildId = message.guildId ?? message.guild?.id;
    if (!guildId) {
      return;
    }
    const guildKnown = await this.ensureKnownGuild(guildId);
    if (!guildKnown) {
      return;
    }

    const channelId = resolvedReaction.message.channelId;
    const emojiKey = resolvedReaction.emoji.id ?? resolvedReaction.emoji.name;
    if (!emojiKey) {
      return;
    }

    const rule = await this.services.reactionRewardService.findApplicable({
      guildId,
      channelId,
      botUserId: user.id,
      emoji: emojiKey,
    });
    if (!rule) {
      return;
    }

    let resolvedMessage: Message;
    try {
      resolvedMessage = message.partial ? await message.fetch() : (message as Message);
    } catch {
      return;
    }

    const author = resolvedMessage.author;
    if (!author || author.bot) {
      return;
    }

    let member: GuildMember | null = resolvedMessage.member ?? null;
    if (!member && resolvedMessage.guild) {
      member = await resolvedMessage.guild.members.fetch(author.id).catch(() => null);
    }
    if (!member) {
      return;
    }

    const resolved = await this.resolveActiveParticipant({
      guildId,
      discordUserId: author.id,
      discordUsername: author.username,
      roleIds: this.getOrderedRoleIds(member),
    }).catch(() => null);
    if (!resolved) {
      return;
    }

    const sanctioned = await this.services.sanctionService.getActiveFlags(resolved.participant.id);
    if (sanctioned.has("CANNOT_RECEIVE_REWARDS")) {
      return;
    }

    await this.services.reactionRewardService.applyReaction({
      guildId,
      rule,
      participantId: resolved.participant.id,
      groupId: resolved.group.id,
      messageId: resolvedMessage.id,
      messageContent: resolvedMessage.content,
      messageAuthorUserId: author.id,
      messageAuthorUsername: author.username,
    });
  }

  /**
   * Handle a reply-based submission where the original message is the actual
   * submission payload and the reply only tells the bot which assignment it is
   * for.
   *
   * The original message provides the submission text and preferred image.
   * The reply only needs to @mention the bot and include the assignment
   * identifier, for example `@Bot submit reflection-1`.
   */
  private async handleReplySubmission(message: Message) {
    if (!message.guild) {
      return;
    }
    const guildId = message.guild.id;

    try {
      // --- 1. Fetch the referenced (original) message -----------------------
      const referencedId = message.reference!.messageId!;
      const channel = message.channel;
      const original = await channel.messages.fetch(referencedId).catch(() => null);

      if (!original) {
        await message.reply("I couldn't find the message you replied to.");
        return;
      }

      // Must be the student's own message
      if (original.author.id !== message.author.id) {
        await message.reply("You can only submit your own messages. Reply to a message you sent.");
        return;
      }

      // --- 2. Extract the preferred submission media -------------------------
      // Prefer media on the original message. If the original is text-only,
      // allow the reply to provide the media instead.
      const mediaAttachment = original.attachments.find((a) =>
        this.isSupportedSubmissionAttachment(a.contentType),
      );

      // Also consider media in the reply itself as a fallback
      const replyMediaAttachment = message.attachments.find((a) =>
        this.isSupportedSubmissionAttachment(a.contentType),
      );

      const attachment = mediaAttachment ?? replyMediaAttachment;

      // Strip the bot mention from the reply so only the assignment selector remains.
      const botMentionPattern = this.client?.user
        ? new RegExp(`<@!?${this.client.user.id}>`, "g")
        : null;

      let commandText = message.content;
      if (botMentionPattern) {
        commandText = commandText.replace(botMentionPattern, "").trim();
      }

      // --- 3. Parse assignment identifier from the reply text ----------------
      // Supported formats:
      //   @Bot submit <assignment>
      //   @Bot <assignment>
      const submitPrefixMatch = commandText.match(/^submit\s+/i);
      const assignmentIdentifier = submitPrefixMatch
        ? commandText.slice(submitPrefixMatch[0].length).trim()
        : commandText.trim();

      if (!assignmentIdentifier) {
        const activeAssignments = await this.services.assignmentService.listActive(guildId);
        await message.reply(
          `Please include the assignment name or ID. Available assignments: ${this.formatAssignmentChoices(activeAssignments)}`,
        );
        return;
      }

      // --- 4. Look up participant -------------------------------------------
      const member =
        message.member ??
        (message.guild ? await message.guild.members.fetch(message.author.id).catch(() => null) : null);

      if (!member) {
        await message.reply("I couldn't determine your current group from Discord. Ask an admin to check your roles.");
        return;
      }

      const { participant } = await this.resolveActiveParticipant({
        guildId,
        discordUserId: message.author.id,
        discordUsername: message.author.username,
        roleIds: this.getOrderedRoleIds(member),
      });

      // --- 5. Resolve assignment --------------------------------------------
      const activeAssignments = await this.services.assignmentService.listActive(guildId);
      const assignmentLookup = this.resolveActiveAssignment(activeAssignments, assignmentIdentifier);

      if (assignmentLookup.kind === "missing") {
        await message.reply({ embeds: [this.buildMissingAssignmentEmbed(assignmentIdentifier, activeAssignments)] });
        return;
      }

      if (assignmentLookup.kind === "ambiguous") {
        await message.reply(
          `Multiple assignments match "${assignmentIdentifier}". Use the assignment ID instead: ${this.formatAssignmentChoices(assignmentLookup.matches)}`,
        );
        return;
      }

      const assignment = assignmentLookup.assignment;

      // --- 6. Collect submission content ------------------------------------
      // The submission content lives on the original message being replied to.
      const originalText = original.content.trim();
      const submissionText = originalText;

      if (!submissionText && !attachment) {
        await message.reply(
          "The message you replied to has no media and no text. There is nothing to submit.",
        );
        return;
      }

      // --- 7. Upload media if present ---------------------------------------
      let imageUrl: string | undefined;
      let imageKey: string | undefined;

      if (attachment) {
        if (attachment.size > 25 * 1024 * 1024) {
          await message.reply("Attachment must be under 25 MB.");
          return;
        }

        if (this.storageService.isConfigured) {
          try {
            const response = await fetch(attachment.url);
            if (!response.ok) {
              await message.reply("Failed to download the attachment. It may have expired — try re-uploading it.");
              return;
            }
            const buffer = Buffer.from(await response.arrayBuffer());
            const result = await this.storageService.upload({
              buffer,
              contentType: attachment.contentType ?? "application/octet-stream",
              folder: `submissions/${guildId}`,
              originalFilename: attachment.name ?? undefined,
            });
            imageUrl = result.url;
            imageKey = result.key;
          } catch {
            await message.reply("Failed to upload the attachment. Please try again or contact an admin.");
            return;
          }
        } else {
          imageUrl = attachment.url;
        }
      }

      // --- 8. Create or confirm replacement --------------------------------
      const replacementPayload = {
        userId: message.author.id,
        guildId,
        assignmentId: assignment.id,
        participantId: participant.id,
        text: submissionText,
        imageUrl,
        imageKey,
        studentDisplay: participant.discordUsername ?? message.author.username,
      };
      const existing = await this.services.submissionService.findForParticipantAssignment({
        guildId,
        assignmentId: assignment.id,
        participantId: participant.id,
      });

      if (existing) {
        if (existing.status !== "PENDING") {
          await message.reply(
            `Your submission has already been reviewed (${existing.status}). Contact an admin if you need to resubmit.`,
          );
          return;
        }

        await this.promptSubmissionReplacement(
          async (payload) => message.reply(payload),
          replacementPayload,
          assignment.title,
        );
        return;
      }

      const result = await this.services.submissionService.createOrReplace({
        guildId,
        assignmentId: assignment.id,
        participantId: participant.id,
        text: submissionText,
        imageUrl,
        imageKey,
      });

      if (
        result.replaced &&
        result.previousImageKey &&
        result.previousImageKey !== imageKey &&
        this.storageService.isConfigured
      ) {
        // Best-effort cleanup for replaced R2 objects. A cleanup failure should
        // not make the submission itself fail.
        await this.storageService.delete(result.previousImageKey).catch(() => {});
      }

      if (result.replaced && result.previousFeedChannelId && result.previousFeedMessageId) {
        await this.deleteSubmissionFeedMessage({
          channelId: result.previousFeedChannelId,
          messageId: result.previousFeedMessageId,
        });
      }

      await this.broadcastSubmissionToFeed({
        guildId,
        submissionId: result.submission.id,
        studentUserId: message.author.id,
        studentDisplay: result.submission.participant?.discordUsername ?? message.author.username,
        assignmentTitle: result.submission.assignment.title,
        groupName: result.submission.group?.displayName ?? "",
        text: submissionText,
        imageUrl: result.submission.imageUrl,
      });

      await message.reply({
        content: this.buildSubmissionReceiptContent({
          action: "received",
          assignmentTitle: result.submission.assignment.title,
          groupName: result.submission.group?.displayName,
          studentUserId: message.author.id,
        }),
        allowedMentions: this.buildStudentAllowedMentions(message.author.id),
      });
    } catch (error) {
      const text = error instanceof AppError ? error.message : "Something went wrong with your submission.";
      await message.reply(text).catch(() => {});
    }
  }

  private async handleAutocomplete(interaction: AutocompleteInteraction) {
    if (!interaction.guildId) {
      await interaction.respond([]);
      return;
    }
    const guildId = interaction.guildId;

    if (interaction.commandName === "submit") {
      const focused = interaction.options.getFocused(true);
      if (focused.name !== "assignment") {
        await interaction.respond([]);
        return;
      }
      const assignments = await this.services.assignmentService.listActive(guildId);
      const query = focused.value.trim().toLowerCase();
      const matches = assignments
        .filter((assignment) => (query.length === 0 ? true : assignment.title.toLowerCase().includes(query)))
        .slice(0, AUTOCOMPLETE_CHOICE_LIMIT)
        .map((assignment) => {
          const name =
            assignment.title.length > AUTOCOMPLETE_CHOICE_NAME_MAX
              ? `${assignment.title.slice(0, AUTOCOMPLETE_CHOICE_NAME_MAX - 1)}…`
              : assignment.title;
          return { name, value: assignment.id };
        });
      await interaction.respond(matches);
      return;
    }

    if (interaction.commandName !== "buy") {
      return;
    }
    const subcommand = interaction.options.getSubcommand();
    if (subcommand !== "personal" && subcommand !== "group") {
      return;
    }
    const focused = interaction.options.getFocused(true);
    if (focused.name !== "item_id") {
      await interaction.respond([]);
      return;
    }
    const audience = subcommand === "group" ? "GROUP" : "INDIVIDUAL";
    const [config, items] = await Promise.all([
      this.services.configService.getOrCreate(guildId),
      this.services.shopService.list(guildId),
    ]);
    const query = focused.value.trim().toLowerCase();
    const matches = items
      .filter((item) => item.enabled && item.audience === audience)
      .filter((item) => (query.length === 0 ? true : item.name.toLowerCase().includes(query)))
      .slice(0, AUTOCOMPLETE_CHOICE_LIMIT)
      .map((item) => {
        const priceLabel = this.formatPointsAmount(item.cost.toString(), config);
        const label = `${item.name} · ${priceLabel}`;
        const name =
          label.length > AUTOCOMPLETE_CHOICE_NAME_MAX
            ? `${label.slice(0, AUTOCOMPLETE_CHOICE_NAME_MAX - 1)}…`
            : label;
        return { name, value: item.id };
      });
    await interaction.respond(matches);
  }

  private async handleKahoot(params: {
    guildId: string;
    interaction: ChatInputCommandInteraction;
    member: GuildMember | null;
    roleIds: string[];
  }) {
    const { guildId, interaction, roleIds } = params;
    if (!interaction.guild) {
      throw new AppError("Kahoot rewards can only be awarded in a server.", 400);
    }

    const config = await this.services.configService.getOrCreate(guildId);
    const guardOk = await this.enforceChannelGuard({
      guildId,
      interaction,
      activity: "points",
      participantId: null,
      config,
    });
    if (!guardOk) return;

    const rollbackCooldown = await this.enforceAwardCommandCooldown({
      guildId,
      member: params.member,
      roleIds,
      userId: interaction.user.id,
      isDeduction: false,
    });

    try {
      const starting = interaction.options.getInteger("starting", true);
      const quantum = interaction.options.getInteger("quantum", true);
      const winnerUsers = [interaction.options.getUser("winner1", true)];
      let sawWinnerGap = false;
      for (let index = 2; index <= KAHOOT_WINNER_COUNT_MAX; index++) {
        const user = interaction.options.getUser(`winner${index}`);
        if (!user) {
          sawWinnerGap = true;
          continue;
        }
        if (sawWinnerGap) {
          throw new AppError("Kahoot winners must be entered without gaps.", 400);
        }
        winnerUsers.push(user);
      }

      const duplicateUserIds = winnerUsers
        .map((user) => user.id)
        .filter((userId, index, ids) => ids.indexOf(userId) !== index);
      if (duplicateUserIds.length > 0) {
        throw new AppError("Each Kahoot winner must be a different member.", 400);
      }

      const payouts = winnerUsers.map((user, index) => ({
        user,
        rank: index + 1,
        currency: starting - quantum * index,
      }));
      const nonPositivePayout = payouts.find((payout) => payout.currency <= 0);
      if (nonPositivePayout) {
        throw new AppError(
          `Winner ${nonPositivePayout.rank} would receive ${this.formatNumber(nonPositivePayout.currency)} currency. Reduce the quantum or raise the starting amount.`,
          400,
        );
      }

      const capabilities = await this.services.roleCapabilityService.listForRoleIds(guildId, roleIds);
      const resolvedCapabilities = resolveCapabilities(capabilities);
      if (!resolvedCapabilities.canAward) {
        throw new AppError("This role cannot award currency.", 403);
      }

      const largestPayout = Math.max(...payouts.map((payout) => payout.currency));
      if (Number.isFinite(resolvedCapabilities.maxAward) && largestPayout > resolvedCapabilities.maxAward) {
        throw new AppError(
          `Largest Kahoot payout (${largestPayout}) exceeds your role's maximum award of ${resolvedCapabilities.maxAward}. Reduce the starting amount or quantum.`,
          403,
        );
      }

      const resolvedWinnerAwards = await Promise.all(
        payouts.map(async (payout) => {
          const guildMember = await interaction.guild!.members.fetch(payout.user.id).catch(() => null);
          if (!guildMember) {
            throw new AppError(`Winner ${payout.rank} is not in this server.`, 404);
          }
          const memberLabel = guildMember.displayName || payout.user.globalName || payout.user.username;
          const { participant } = await this.resolveWalletParticipant({
            guildId,
            discordUserId: payout.user.id,
            discordUsername: payout.user.username,
            roleIds: this.getOrderedRoleIds(guildMember),
          });
          const sanctioned = await this.services.sanctionService.getActiveFlags(participant.id);
          if (sanctioned.has("CANNOT_RECEIVE_REWARDS")) {
            throw new AppError(`${memberLabel} cannot receive rewards right now.`, 403);
          }
          return {
            ...payout,
            participant,
            memberLabel,
          };
        }),
      );

      await this.services.prisma.$transaction(async (tx) => {
        for (const award of resolvedWinnerAwards) {
          await this.services.participantCurrencyService.awardParticipants({
            guildId,
            actor: {
              userId: interaction.user.id,
              username: interaction.user.username,
              roleIds,
            },
            targetParticipantIds: [award.participant.id],
            currencyDelta: award.currency,
            description: `Kahoot #${award.rank}: ${award.memberLabel}`,
            executor: tx,
          });
        }
      });

      const summary = resolvedWinnerAwards
        .map(
          (award) =>
            `#${award.rank} ${this.formatUserReference(award.user.id, award.memberLabel)} earned ${this.formatCurrencyAmount(award.currency, config)}`,
        )
        .join("\n");
      await interaction.reply({
        content: `Kahoot awarded:\n${summary}`,
        allowedMentions: { users: resolvedWinnerAwards.map((award) => award.user.id) },
      });
    } catch (error) {
      rollbackCooldown?.();
      throw error;
    }
  }

  private async handleLuckyDrawStart(params: {
    guildId: string;
    interaction: ChatInputCommandInteraction;
    member: GuildMember | null;
    roleIds: string[];
  }) {
    const { interaction, guildId } = params;
    if (!interaction.guild || !interaction.channel || !interaction.channel.isTextBased()) {
      throw new AppError("Lucky draws can only be started in a server text channel.", 400);
    }

    const luckyDrawConfig = await this.services.configService.getOrCreate(guildId);
    const luckyDrawGuardOk = await this.enforceChannelGuard({
      guildId,
      interaction,
      activity: "luckyDraw",
      participantId: null,
      config: luckyDrawConfig,
    });
    if (!luckyDrawGuardOk) return;

    const isAdmin = await this.canBypassActionCooldown(guildId, params.member, params.roleIds);
    let resolvedCapabilities: ResolvedCapabilities | null = null;
    if (!isAdmin) {
      const capabilities = await this.services.roleCapabilityService.listForRoleIds(
        guildId,
        params.roleIds,
      );
      resolvedCapabilities = resolveCapabilities(capabilities);
      if (!resolvedCapabilities.canAward) {
        throw new AppError("Only roles with the award capability can start a lucky draw.", 403);
      }
    }

    const rollbackCooldown = await this.enforceAwardCommandCooldown({
      guildId,
      member: params.member,
      roleIds: params.roleIds,
      userId: interaction.user.id,
      isDeduction: false,
    });

    try {
      const durationInput = interaction.options.getString("duration", true);
      const prize = interaction.options.getInteger("prize", true);
      const winnerCount = interaction.options.getInteger("winners") ?? 1;
      const description = interaction.options.getString("description") ?? null;
      const durationMs = parseDuration(durationInput);

      if (resolvedCapabilities && Number.isFinite(resolvedCapabilities.maxAward)) {
        const totalPayout = prize * winnerCount;
        if (totalPayout > resolvedCapabilities.maxAward) {
          throw new AppError(
            `Total lucky-draw payout (${totalPayout}) exceeds your role's maximum award of ${resolvedCapabilities.maxAward}. Reduce the prize or winner count.`,
            403,
          );
        }
      }

      const draw = await this.services.luckyDrawService.create({
        guildId,
        channelId: interaction.channelId!,
        createdByUserId: interaction.user.id,
        createdByUsername: interaction.user.username,
        description,
        prizeAmount: prize,
        winnerCount,
        durationMs,
      });

      const config = await this.services.configService.getOrCreate(guildId);
      const embed = this.buildLuckyDrawEmbed({
        draw,
        config,
        entrantCount: 0,
        status: "active",
      });
      const components = [this.buildLuckyDrawActionRow(draw.id)];

      const channel = interaction.channel as GuildTextBasedChannel;
      const sent = await channel.send({ embeds: [embed], components });
      await this.services.luckyDrawService.attachMessage(draw.id, sent.id);
      this.scheduleLuckyDraw({ ...draw, messageId: sent.id });

      await interaction.reply({
        content: `🎲 Lucky draw started — ends ${this.formatRelativeTimestamp(draw.endsAt)}.`,
        ephemeral: true,
      });
    } catch (error) {
      rollbackCooldown?.();
      throw error;
    }
  }

  private async handleLuckyDrawButton(interaction: ButtonInteraction) {
    const parts = interaction.customId.split(":");
    if (parts.length < 3 || parts[0] !== "luckydraw") {
      return;
    }
    const [, kind, drawId] = parts as [string, string, string];

    await interaction.deferReply({ ephemeral: true });

    if (kind === "enter") {
      await this.handleLuckyDrawEnter(interaction, drawId);
      return;
    }
    if (kind === "entrants") {
      await this.handleLuckyDrawListEntrants(interaction, drawId);
      return;
    }
  }

  private async handleLuckyDrawEnter(interaction: ButtonInteraction, drawId: string) {
    const member = interaction.member;
    const displayName =
      member && "displayName" in member && typeof member.displayName === "string"
        ? member.displayName
        : interaction.user.username;

    await this.services.luckyDrawService.recordEntry({
      drawId,
      userId: interaction.user.id,
      username: displayName,
    });

    const [draw, entrantCount] = await Promise.all([
      this.services.luckyDrawService.findById(drawId),
      this.services.luckyDrawService.countEntries(drawId),
    ]);

    if (draw) {
      const config = await this.services.configService.getOrCreate(draw.guildId);
      await this.refreshLuckyDrawAnnouncement(draw, entrantCount, config, "active");
    }

    await interaction.editReply({
      content: `🎲 You're in! ${entrantCount} ${entrantCount === 1 ? "entrant" : "entrants"} so far.`,
    });
  }

  private async handleLuckyDrawListEntrants(interaction: ButtonInteraction, drawId: string) {
    const entrants = await this.services.luckyDrawService.listEntrants(drawId);
    if (entrants.length === 0) {
      await interaction.editReply({ content: "No one has entered this draw yet." });
      return;
    }
    const lines = entrants.map((entry, index) => `${index + 1}. <@${entry.userId}>`);
    const body = this.truncateText(lines.join("\n"), 1900);
    await interaction.editReply({
      content: `Entrants (${entrants.length}):\n${body}`,
      allowedMentions: { parse: [] },
    });
  }

  private buildLuckyDrawActionRow(drawId: string) {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`luckydraw:enter:${drawId}`)
        .setLabel("Enter")
        .setEmoji("🎲")
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`luckydraw:entrants:${drawId}`)
        .setLabel("Who's in?")
        .setEmoji("👀")
        .setStyle(ButtonStyle.Secondary),
    );
  }

  private buildLuckyDrawEmbed(params: {
    draw: { id: string; description: string | null; prizeAmount: { toString(): string } | unknown; winnerCount: number; endsAt: Date; createdByUserId: string };
    config: GuildConfig;
    entrantCount: number;
    status: "active" | "completed-empty" | "completed";
    winnerUserIds?: string[];
  }) {
    const { draw, config, entrantCount, status, winnerUserIds } = params;
    const prizeNumber = decimalToNumber(draw.prizeAmount as never);
    const prizeText = this.formatCurrencyAmount(prizeNumber, config);
    const winnerLine = draw.winnerCount === 1 ? "1 winner" : `${draw.winnerCount} winners`;
    const fields = [
      { name: "Prize", value: `${prizeText} each`, inline: true },
      { name: "Winners", value: winnerLine, inline: true },
      { name: "Entrants", value: String(entrantCount), inline: true },
    ];

    let descriptionLines: string[];
    if (status === "active") {
      descriptionLines = [
        draw.description ?? "Click 🎲 Enter to take part!",
        `Ends ${this.formatRelativeTimestamp(draw.endsAt)}.`,
      ];
    } else if (status === "completed-empty") {
      descriptionLines = [
        draw.description ?? "Lucky draw — no entrants this time.",
        "No one entered, so no winner was picked.",
      ];
    } else {
      const mentions = (winnerUserIds ?? []).map((id) => `<@${id}>`).join(" ");
      descriptionLines = [
        draw.description ?? "🎉 Lucky draw complete!",
        mentions.length > 0 ? `Winners: ${mentions}` : "No winners.",
      ];
    }

    const colour = status === "active" ? 0xfbbf24 : status === "completed-empty" ? 0x6b7280 : 0x10b981;
    const title = status === "active" ? "🎲 Lucky draw is live!" : "🎲 Lucky draw ended";

    return new EmbedBuilder()
      .setColor(colour)
      .setTitle(title)
      .setDescription(descriptionLines.join("\n\n"))
      .addFields(fields)
      .setFooter({ text: `Started by ${this.formatUserReference(draw.createdByUserId, "staff")}` });
  }

  private formatRelativeTimestamp(when: Date) {
    const seconds = Math.floor(when.getTime() / 1000);
    return `<t:${seconds}:R>`;
  }

  private async refreshLuckyDrawAnnouncement(
    draw: { id: string; channelId: string; messageId: string | null; description: string | null; prizeAmount: unknown; winnerCount: number; endsAt: Date; createdByUserId: string },
    entrantCount: number,
    config: GuildConfig,
    status: "active" | "completed-empty" | "completed",
    winnerUserIds?: string[],
  ) {
    if (!this.client || !draw.messageId) return;
    const channel = await this.client.channels.fetch(draw.channelId).catch(() => null);
    if (!channel || !channel.isTextBased()) return;
    const message = await (channel as GuildTextBasedChannel).messages.fetch(draw.messageId).catch(() => null);
    if (!message) return;
    const embed = this.buildLuckyDrawEmbed({ draw, config, entrantCount, status, winnerUserIds });
    const components = status === "active" ? [this.buildLuckyDrawActionRow(draw.id)] : [];
    await message.edit({ embeds: [embed], components, allowedMentions: { parse: [] } }).catch((error) => {
      console.error("Failed to refresh lucky draw announcement", error);
    });
  }

  private scheduleLuckyDraw(draw: { id: string; endsAt: Date; messageId?: string | null }) {
    const existing = this.luckyDrawTimers.get(draw.id);
    if (existing) {
      clearTimeout(existing);
    }
    const delay = Math.max(0, draw.endsAt.getTime() - Date.now());
    const timer = setTimeout(() => {
      this.luckyDrawTimers.delete(draw.id);
      this.runLuckyDrawSettlement(draw.id).catch((error) => {
        console.error("Failed to settle lucky draw", error);
      });
    }, delay);
    this.luckyDrawTimers.set(draw.id, timer);
  }

  private async runLuckyDrawSettlement(drawId: string) {
    const result = await this.services.luckyDrawService.settle(drawId);
    const draw = result.draw;
    const guildId = draw.guildId;
    const config = await this.services.configService.getOrCreate(guildId);
    const totalEntrants = await this.services.luckyDrawService.countEntries(drawId);

    if (result.winners.length === 0) {
      if (!draw.paidOutAt) {
        await this.services.luckyDrawService.markPaidOut(drawId);
      }
      await this.refreshLuckyDrawAnnouncement(draw, totalEntrants, config, "completed-empty");
      if (draw.status !== "COMPLETED") {
        await this.services.luckyDrawService.markCompleted(drawId);
      }
      return;
    }

    const guild = this.client ? await this.client.guilds.fetch(guildId).catch(() => null) : null;
    const resolvedParticipantIds: string[] = [];
    const resolvedWinnerUserIds: string[] = [];
    const skippedWinnerUserIds: string[] = [];
    for (const winner of result.winners) {
      try {
        const guildMember = guild ? await guild.members.fetch(winner.userId).catch(() => null) : null;
        // Only pay winners who are still in the server. Without this, a winner
        // who left before settlement would resolve to an empty role list and,
        // with group-less earning on, be provisioned and paid anyway.
        if (!guildMember) {
          skippedWinnerUserIds.push(winner.userId);
          continue;
        }
        // Prizes are wallet currency, so a winner only needs a participant, not a
        // group — resolveWalletParticipant lets group-less entrants collect.
        const { participant } = await this.resolveWalletParticipant({
          guildId,
          discordUserId: winner.userId,
          discordUsername: winner.username ?? guildMember.user?.username,
          roleIds: this.getOrderedRoleIds(guildMember),
        });
        const sanctioned = await this.services.sanctionService.getActiveFlags(participant.id);
        if (sanctioned.has("CANNOT_RECEIVE_REWARDS")) {
          skippedWinnerUserIds.push(winner.userId);
          continue;
        }
        resolvedParticipantIds.push(participant.id);
        resolvedWinnerUserIds.push(winner.userId);
      } catch (error) {
        skippedWinnerUserIds.push(winner.userId);
        console.warn(`Lucky draw ${drawId}: skipping unresolvable winner ${winner.userId}`, error);
      }
    }

    const prizeNumber = decimalToNumber(draw.prizeAmount as never);

    if (!draw.paidOutAt) {
      if (resolvedParticipantIds.length === 0) {
        await this.services.luckyDrawService.markPaidOut(drawId);
      } else {
        await this.services.prisma.$transaction(async (tx) => {
          await this.services.participantCurrencyService.awardParticipants({
            guildId,
            actor: {
              userId: draw.createdByUserId,
              username: draw.createdByUsername ?? undefined,
              roleIds: [],
            },
            targetParticipantIds: resolvedParticipantIds,
            currencyDelta: prizeNumber,
            description: `Lucky draw win — ${this.formatCurrencyAmount(prizeNumber, config)} each`,
            type: "LUCKYDRAW_WIN",
            systemAction: true,
            executor: tx,
          });
          await tx.luckyDraw.update({
            where: { id: drawId },
            data: { paidOutAt: new Date() },
          });
        });

        if (this.client) {
          const channel = await this.client.channels.fetch(draw.channelId).catch(() => null);
          if (channel && channel.isTextBased()) {
            const mentions = resolvedWinnerUserIds.map((id) => `<@${id}>`).join(" ");
            await (channel as GuildTextBasedChannel)
              .send({
                content: `🎉 Lucky draw winners! ${mentions} — each won ${this.formatCurrencyAmount(prizeNumber, config)}!`,
                allowedMentions: { users: resolvedWinnerUserIds },
              })
              .catch((error) => {
                console.error("Failed to post lucky draw winner announcement", error);
              });
          }
        }
      }
    }

    const allWinnerUserIds = result.winners.map((entry) => entry.userId);
    await this.refreshLuckyDrawAnnouncement(draw, totalEntrants, config, "completed", allWinnerUserIds);

    if (draw.status !== "COMPLETED") {
      await this.services.luckyDrawService.markCompleted(drawId);
    }

    if (skippedWinnerUserIds.length > 0) {
      console.warn(
        `Lucky draw ${drawId} settled with ${skippedWinnerUserIds.length} unresolvable winner(s) skipped:`,
        skippedWinnerUserIds,
      );
    }
  }

  private async resumeLuckyDraws() {
    const draws = await this.services.luckyDrawService.listResumable();
    for (const draw of draws) {
      this.scheduleLuckyDraw(draw);
    }
  }

  private async handleCommand(interaction: ChatInputCommandInteraction) {
    if (!interaction.guildId) {
      return;
    }
    const guildId = interaction.guildId;

    if (interaction.commandName === "sell" ||
      (interaction.commandName === "buy" && interaction.options.getSubcommand() === "group")) {
      await interaction.deferReply({ ephemeral: true });
    }

    if (interaction.commandName === "leaderboard") {
      await interaction.deferReply();
      const view = await this.buildLeaderboardView({ guildId, ownerId: interaction.user.id, page: 1 });
      if (view.totalEntries === 0) {
        await interaction.editReply({ content: "No groups yet." });
        return;
      }
      await interaction.editReply({ embeds: [view.embed], components: view.row ? [view.row] : [] });
      return;
    }

    if (interaction.commandName === "forbes") {
      await interaction.deferReply();
      const view = await this.buildForbesView({
        guildId,
        ownerId: interaction.user.id,
        page: 1,
        guild: interaction.guild,
      });
      if (view.totalEntries === 0) {
        await interaction.editReply({ content: "No participants yet." });
        return;
      }
      await interaction.editReply({ embeds: [view.embed], components: view.row ? [view.row] : [] });
      return;
    }

    const member = await this.resolveGuildMember(
      interaction.member instanceof GuildMember ? interaction.member : null,
      async () => (await interaction.guild?.members.fetch(interaction.user.id)) ?? null,
    );
    const roleIds = this.getOrderedRoleIds(member ?? null);
    const actor = {
      userId: interaction.user.id,
      username: interaction.user.username,
      roleIds,
    };

    switch (interaction.commandName) {
      case "balance": {
        const { group, participant } = await this.resolveWalletParticipant({
          guildId,
          discordUserId: interaction.user.id,
          discordUsername: interaction.user.username,
          roleIds,
        });
        const [config, balance, walletBalance, groupLeaderboard, currencyLeaderboard] = await Promise.all([
          this.services.configService.getOrCreate(guildId),
          group
            ? this.services.economyService.getGroupBalance(group.id)
            : Promise.resolve({ pointsBalance: 0, currencyBalance: 0 }),
          this.services.participantCurrencyService.getParticipantBalance(participant.id),
          this.services.economyService.getLeaderboard(guildId),
          this.services.participantService.getCurrencyLeaderboard(guildId),
        ]);

        const groupRankIndex = group ? groupLeaderboard.findIndex((entry) => entry.id === group.id) : -1;
        const walletRankIndex = currencyLeaderboard.findIndex((entry) => entry.id === participant.id);
        const formatRankOf = (index: number, total: number) =>
          index >= 0
            ? index < 3
              ? `${this.formatRankMarker(index)} of ${total}`
              : `#${index + 1} of ${total}`
            : "Unranked";

        const memberDisplayName =
          member?.displayName ?? interaction.user.globalName ?? interaction.user.username;

        const embed = new EmbedBuilder()
          .setColor(BALANCE_EMBED_COLOUR)
          .setAuthor({
            name: memberDisplayName,
            iconURL: interaction.user.displayAvatarURL(),
          })
          .setTitle("Your Balance")
          .setDescription(
            group
              ? `Snapshot of your shared ${config.pointsName} and personal ${config.currencyName}.`
              : `Snapshot of your personal ${config.currencyName}. Join a group to start earning shared ${config.pointsName}.`,
          )
          .addFields(
            {
              name: `Group ${config.pointsName}`,
              value: group
                ? [
                    `**${group.displayName}**`,
                    this.formatPointsAmount(balance.pointsBalance, config),
                    `Rank ${formatRankOf(groupRankIndex, groupLeaderboard.length)}`,
                  ].join("\n")
                : "_No group yet_",
              inline: true,
            },
            {
              name: `Wallet ${config.currencyName}`,
              value: [
                `**${memberDisplayName}**`,
                this.formatCurrencyAmount(walletBalance, config),
                `Rank ${formatRankOf(walletRankIndex, currencyLeaderboard.length)}`,
              ].join("\n"),
              inline: true,
            },
          )
          .setFooter({
            text: `Group ${config.pointsName} fuel /leaderboard and /buy group · Wallet ${config.currencyName} powers /forbes, /transfer, /donate, and /bet.`,
          });

        await interaction.reply({ embeds: [embed], ephemeral: true });
        return;
      }
      case "ledger": {
        const view = await this.buildLedgerView({ guildId, ownerId: interaction.user.id, page: 1 });
        if (view.entryCount === 0) {
          await interaction.reply({ content: "No ledger entries yet." });
          return;
        }
        await interaction.reply({ embeds: [view.embed], components: view.row ? [view.row] : [] });
        return;
      }
      case "gofundme": {
        const subcommand = interaction.options.getSubcommand();
        const config = await this.services.configService.getOrCreate(guildId);

        if (subcommand === "set") {
          await this.assertCanManageGoFundMe(guildId, member ?? null, roleIds);
          const goal = interaction.options.getNumber("goal", true);
          const title = interaction.options.getString("title") ?? "Class GoFundMe";
          const summary = await this.services.goFundMeService.setActiveCampaign({
            guildId,
            actor,
            title,
            goalPoints: goal,
          });
          await interaction.reply({
            content: `GoFundMe goal set to ${this.formatCurrencyAmount(goal, config)}.`,
            embeds: [await this.buildGoFundMeEmbed(summary, config, interaction.guild)],
          });
          return;
        }

        if (subcommand === "donate") {
          const amount = interaction.options.getNumber("amount", true);
          const { group, participant } = await this.resolveActiveParticipant({
            guildId,
            discordUserId: interaction.user.id,
            discordUsername: interaction.user.username,
            roleIds,
          });
          const guardOk = await this.enforceChannelGuard({
            guildId,
            interaction,
            activity: "points",
            participantId: participant.id,
            config,
          });
          if (!guardOk) return;
          const sourceLabel = this.formatUserReference(interaction.user.id, member?.displayName ?? interaction.user.username);
          const result = await this.services.goFundMeService.donatePersonalCurrency({
            guildId,
            actor,
            participantId: participant.id,
            groupId: group.id,
            amount,
            description: `${interaction.user.username} donated ${this.formatCurrencyAmount(amount, config)} from their wallet to GoFundMe`,
          });
          await interaction.reply({
            content: `${sourceLabel} donated ${this.formatCurrencyAmount(amount, config)} from their wallet to GoFundMe.`,
            embeds: [await this.buildGoFundMeEmbed(result.summary, config, interaction.guild)],
          });
          return;
        }

        if (subcommand === "leaderboard") {
          const leaderboard = await this.services.goFundMeService.getActiveLeaderboard(guildId);
          if (!leaderboard) {
            await interaction.reply("No active GoFundMe campaign. Ask an admin to run /gofundme set.");
            return;
          }
          await interaction.reply({ embeds: [await this.buildGoFundMeLeaderboardEmbed(leaderboard, config, interaction.guild)] });
          return;
        }

        const summary = await this.services.goFundMeService.getActiveSummary(guildId);
        if (!summary) {
          await interaction.reply("No active GoFundMe campaign. Ask an admin to run /gofundme set.");
          return;
        }
        await interaction.reply({ embeds: [await this.buildGoFundMeEmbed(summary, config, interaction.guild)] });
        return;
      }
      case "transfer": {
        const targetUser = interaction.options.getUser("member", true);
        if (targetUser.bot) {
          throw new AppError("You can't transfer currency to a bot.", 400);
        }
        const amount = interaction.options.getNumber("amount", true);
        const config = await this.services.configService.getOrCreate(guildId);
        const sourceLabel = this.formatUserReference(interaction.user.id, member?.displayName ?? interaction.user.username);
        const { participant: sourceParticipant } = await this.resolveWalletParticipant({
          guildId,
          discordUserId: interaction.user.id,
          discordUsername: interaction.user.username,
          roleIds,
        });
        const transferGuardOk = await this.enforceChannelGuard({
          guildId,
          interaction,
          activity: "points",
          participantId: sourceParticipant.id,
          config,
        });
        if (!transferGuardOk) return;
        await this.services.sanctionService.assertNotSanctioned(
          sourceParticipant.id,
          "CANNOT_TRANSFER",
          { message: "🚫 You are sanctioned and cannot transfer currency right now." },
        );
        const targetMember = await interaction.guild?.members.fetch(targetUser.id).catch(() => null);
        if (!targetMember) {
          throw new AppError("Target user is not in this server.", 404);
        }
        const targetLabel = this.formatUserReference(
          targetUser.id,
          targetMember.displayName || targetUser.globalName || targetUser.username,
        );
        const { participant: targetParticipant } = await this.resolveWalletParticipant({
          guildId,
          discordUserId: targetUser.id,
          discordUsername: targetUser.username,
          roleIds: this.getOrderedRoleIds(targetMember),
        });
        await this.services.participantCurrencyService.transferCurrency({
          guildId,
          actor,
          sourceParticipantId: sourceParticipant.id,
          targetParticipantId: targetParticipant.id,
          amount,
          description: `${interaction.user.username} transferred ${amount} to ${targetUser.username}`,
        });
        await interaction.reply(`${sourceLabel} transferred ${this.formatCurrencyAmount(amount, config)} to ${targetLabel}.`);
        return;
      }
      case "donate": {
        const amount = interaction.options.getNumber("amount", true);
        const { group, participant: sourceParticipant } = await this.resolveActiveParticipant({
          guildId,
          discordUserId: interaction.user.id,
          discordUsername: interaction.user.username,
          roleIds,
        });
        const config = await this.services.configService.getOrCreate(guildId);
        const donateGuardOk = await this.enforceChannelGuard({
          guildId,
          interaction,
          activity: "points",
          participantId: sourceParticipant.id,
          config,
        });
        if (!donateGuardOk) return;
        const conversionRate = config.groupPointsPerCurrencyDonation.toNumber();
        const conversion = convertDonation(amount, conversionRate);
        if (conversion.groupPoints <= 0) {
          throw new AppError(
            `Donate at least ${this.formatCurrencyAmount(conversion.minimumAmount, config)} to add ${this.formatPointsAmount(conversion.minimumPoints, config)}.`,
            400,
          );
        }
        const donation = await this.services.economyService.donateParticipantCurrencyToGroupPoints({
          guildId,
          actor,
          participantId: sourceParticipant.id,
          groupId: group.id,
          amount,
          conversionRate,
          description: `${interaction.user.username} donated ${this.formatCurrencyAmount(conversion.currencySpent, config)} to ${group.displayName}`,
        });
        const sourceLabel = this.formatUserReference(interaction.user.id, member?.displayName ?? interaction.user.username);
        const groupLabel = this.formatGroupReference(group);
        const leftover =
          donation.currencyKept > 0
            ? ` The other ${this.formatCurrencyAmount(donation.currencyKept, config)} stayed in their wallet.`
            : "";
        await interaction.reply(
          `${sourceLabel} donated ${this.formatCurrencyAmount(donation.currencySpent, config)} to ${groupLabel}, adding ${this.formatPointsAmount(donation.groupPointsAward, config)}.${leftover}`,
        );
        return;
      }
      case "award":
      case "deduct": {
        const awardConfig = await this.services.configService.getOrCreate(guildId);
        const awardGuardOk = await this.enforceChannelGuard({
          guildId,
          interaction,
          activity: "points",
          participantId: null,
          config: awardConfig,
        });
        if (!awardGuardOk) return;
        const subcommand = interaction.options.getSubcommand();
        const commandKey = `${interaction.commandName}:${subcommand}` as AwardLikeCommandKey;
        const commandConfig = getAwardCommandConfig(commandKey);
        const rollbackCooldown = await this.enforceAwardCommandCooldown({
          guildId,
          member: member ?? null,
          roleIds,
          userId: interaction.user.id,
          isDeduction: commandConfig.isDeduction,
        });
        try {
          const targets = commandConfig.includesGroupTargets ? interaction.options.getString("targets", true) : null;
          const points =
            commandConfig.includesGroupPoints && commandConfig.groupAmountOptionName
              ? interaction.options.getNumber(commandConfig.groupAmountOptionName, true)
              : 0;
          const currency =
            (commandConfig.includesSingleMemberCurrency ||
              commandConfig.includesBulkMemberCurrency ||
              commandConfig.includesMembersList) &&
            commandConfig.memberAmountOptionName
              ? interaction.options.getNumber(commandConfig.memberAmountOptionName, true)
              : 0;
          const targetMember = commandConfig.includesSingleMemberCurrency
            ? interaction.options.getUser("member", true)
            : null;
          const reason =
            interaction.options.getString("reason") ??
            (commandConfig.isDeduction ? "Manual deduction via Discord command" : "Manual award via Discord command");
          const sign = commandConfig.isDeduction ? -1 : 1;
          const targetGroups = commandConfig.includesGroupTargets ? await this.resolveTargetGroups(guildId, targets ?? "") : [];

          if (commandConfig.includesGroupTargets && targetGroups.length === 0) {
            throw new AppError("Choose at least one target group.", 400);
          }

          if (commandConfig.includesGroupPoints && points === 0) {
            throw new AppError("Points delta must be greater than zero.", 400);
          }

          let currencyParticipant:
            | Awaited<ReturnType<BotRuntime["resolveActiveParticipant"]>>["participant"]
            | undefined;
          let currencyMemberLabel: string | undefined;
          let bulkCurrencyParticipantIds: string[] = [];
          let bulkCurrencyGroupSummary = "";
          let listedCurrencyParticipantIds: string[] = [];
          let listedMemberLabels: string[] = [];
          if (currency !== 0) {
            if (commandConfig.includesSingleMemberCurrency && !targetMember) {
              throw new AppError("Choose a member when awarding or deducting currency.", 400);
            }

            if (commandConfig.includesSingleMemberCurrency && targetMember) {
              const memberRecord = await interaction.guild?.members.fetch(targetMember.id).catch(() => null);
              if (!memberRecord) {
                throw new AppError("Selected member is not in this server.", 404);
              }
              currencyMemberLabel = memberRecord.displayName || targetMember.globalName || targetMember.username;

              ({ participant: currencyParticipant } = await this.resolveWalletParticipant({
                guildId,
                discordUserId: targetMember.id,
                discordUsername: targetMember.username,
                roleIds: this.getOrderedRoleIds(memberRecord),
              }));
            }
          }

          if (commandConfig.includesMembersList) {
            if (!interaction.guild) {
              throw new AppError("This command is only available in a server.", 400);
            }

            const rawMembers = interaction.options.getString("members", true);
            const ids = parseMembersList(rawMembers);
            if (ids.length === 0) {
              throw new AppError("List at least one member.", 400);
            }
            if (ids.length > CURRENCY_BULK_MAX_MEMBERS) {
              throw new AppError(
                `List up to ${CURRENCY_BULK_MAX_MEMBERS} members at a time (got ${ids.length}).`,
                400,
              );
            }

            const guild = interaction.guild;
            const fetched = await Promise.all(
              ids.map(async (id) => {
                const member = await guild.members.fetch(id).catch(() => null);
                return { id, member };
              }),
            );
            const missing = fetched.filter((entry) => !entry.member).map((entry) => entry.id);
            if (missing.length > 0) {
              throw new AppError(
                `These members are not in this server: ${missing.map((id) => `<@${id}>`).join(", ")}`,
                404,
              );
            }

            const resolved = await Promise.all(
              fetched.map(async ({ member }) => {
                const guildMember = member!;
                const label = guildMember.displayName || guildMember.user.globalName || guildMember.user.username;
                const { participant } = await this.resolveWalletParticipant({
                  guildId,
                  discordUserId: guildMember.user.id,
                  discordUsername: guildMember.user.username,
                  roleIds: this.getOrderedRoleIds(guildMember),
                });
                return {
                  participantId: participant.id,
                  label: this.formatUserReference(guildMember.user.id, label),
                };
              }),
            );

            const seen = new Set<string>();
            for (const entry of resolved) {
              if (seen.has(entry.participantId)) continue;
              seen.add(entry.participantId);
              listedCurrencyParticipantIds.push(entry.participantId);
              listedMemberLabels.push(entry.label);
            }
          }

          if (commandConfig.includesBulkMemberCurrency) {
            if (!interaction.guild) {
              throw new AppError("This command is only available in a server.", 400);
            }

            const prefetchedMembers = await interaction.guild.members.fetch();
            const syncedTargetGroups = await Promise.all(
              targetGroups.map((group) =>
                this.syncGroupParticipantsFromGuild({
                  guildId,
                  groupId: group.id,
                  roleId: group.roleId,
                  guild: interaction.guild,
                  prefetchedMembers,
                }),
              ),
            );

            bulkCurrencyParticipantIds = Array.from(
              new Set(syncedTargetGroups.flatMap((syncedGroup) => syncedGroup.participantIds)),
            );
            bulkCurrencyGroupSummary = syncedTargetGroups
              .map((syncedGroup, index) => ({
                displayName: this.formatGroupReference(targetGroups[index]!),
                count: syncedGroup.count,
              }))
              .filter((group) => group.count > 0)
              .map((group) => `${group.displayName} (${group.count})`)
              .join(", ");

            if (bulkCurrencyParticipantIds.length === 0) {
              throw new AppError("No eligible members found for the selected groups.", 404);
            }
          }

          if (targetGroups.length > 0) {
            await this.services.prisma.$transaction(async (tx) => {
              if (commandConfig.includesGroupPoints) {
                await this.services.economyService.awardGroups({
                  guildId,
                  actor,
                  targetGroupIds: targetGroups.map((group) => group.id),
                  pointsDelta: points * sign,
                  currencyDelta: 0,
                  description: reason,
                  executor: tx,
                });
              }

              if (currencyParticipant && currency !== 0) {
                await this.services.participantCurrencyService.awardParticipants({
                  guildId,
                  actor,
                  targetParticipantIds: [currencyParticipant.id],
                  currencyDelta: currency * sign,
                  description: reason,
                  executor: tx,
                });
              }

              if (bulkCurrencyParticipantIds.length > 0 && currency !== 0) {
                await this.services.participantCurrencyService.awardParticipants({
                  guildId,
                  actor,
                  targetParticipantIds: bulkCurrencyParticipantIds,
                  currencyDelta: currency * sign,
                  description: reason,
                  executor: tx,
                });
              }
            });
          } else if (currency !== 0) {
            if (currencyParticipant) {
              await this.services.participantCurrencyService.awardParticipants({
                guildId,
                actor,
                targetParticipantIds: [currencyParticipant.id],
                currencyDelta: currency * sign,
                description: reason,
              });
            } else if (listedCurrencyParticipantIds.length > 0) {
              await this.services.participantCurrencyService.awardParticipants({
                guildId,
                actor,
                targetParticipantIds: listedCurrencyParticipantIds,
                currencyDelta: currency * sign,
                description: reason,
              });
            }
          }

          const config = await this.services.configService.getOrCreate(guildId);
          const direction = commandConfig.isDeduction ? "from" : "to";
          const summaries = [
            commandConfig.includesGroupPoints && targetGroups.length > 0
              ? `${this.formatPointsAmount(Math.abs(points), config)} ${direction} ${targetGroups.map((group) => this.formatGroupReference(group)).join(", ")}`
              : null,
            currencyParticipant && currency !== 0
              ? `${this.formatCurrencyAmount(Math.abs(currency), config)} ${direction} ${this.formatUserReference(
                  targetMember?.id,
                  currencyMemberLabel ?? currencyParticipant.discordUsername ?? currencyParticipant.indexId,
                )}`
              : null,
            bulkCurrencyParticipantIds.length > 0 && currency !== 0
              ? `${this.formatCurrencyAmount(Math.abs(currency), config)} each ${direction} ${bulkCurrencyParticipantIds.length} member${
                  bulkCurrencyParticipantIds.length === 1 ? "" : "s"
                } across ${bulkCurrencyGroupSummary}`
              : null,
            listedCurrencyParticipantIds.length > 0 && currency !== 0
              ? `${this.formatCurrencyAmount(Math.abs(currency), config)} each ${direction} ${listedMemberLabels.join(", ")}`
              : null,
          ].filter((value): value is string => value !== null);

          await interaction.reply(
            `${commandConfig.isDeduction ? "Deducted" : "Awarded"} ${summaries.join(" and ")}. Reason: ${reason}`,
          );
          return;
        } catch (error) {
          rollbackCooldown?.();
          throw error;
        }
      }
      case "sell": {
        const config = await this.services.configService.getOrCreate(guildId);
        const channelId = config.listingChannelId;
        if (channelId && !(await this.resolveGuildTextChannel(guildId, channelId))) {
          throw new AppError("A configured channel is not a text channel in this guild.", 404);
        }
        const title = interaction.options.getString("title", true);
        const description = interaction.options.getString("description", true);
        const quantity = interaction.options.getInteger("quantity");
        const listing = await this.services.listingService.create({
          guildId,
          actor,
          title,
          description,
          quantity,
          channelId,
        });

        if (channelId) {
          await this.postListing(
            guildId,
            channelId,
            `New listing from ${this.formatUserReference(
              interaction.user.id,
              member?.displayName ?? interaction.user.username,
            )}: **${listing.title}**\n${listing.description}\nQuantity: ${listing.quantity ?? "infinite"}`,
          );
        }

        await interaction.editReply({ content: `Created listing: ${listing.title}` });
        return;
      }
      case "store": {
        const audience: StoreAudience = interaction.options.getSubcommand() === "group" ? "group" : "personal";
        const view = await this.buildStoreView({ guildId, ownerId: interaction.user.id, audience, page: 1 });
        if (view.totalItems === 0) {
          await interaction.reply({
            content:
              audience === "group"
                ? "No group-purchase items are available right now."
                : "No personal items are available right now.",
            ephemeral: true,
          });
          return;
        }
        await interaction.reply({
          embeds: [view.embed],
          components: view.row ? [view.row] : [],
          ephemeral: true,
        });
        return;
      }
      case "inventory": {
        const audience: InventoryAudience = interaction.options.getSubcommand() === "group" ? "group" : "personal";
        const view = await this.buildInventoryView({
          guildId,
          ownerId: interaction.user.id,
          audience,
          page: 1,
          guild: interaction.guild,
          displayName: member?.displayName ?? interaction.user.username,
        });
        await interaction.reply({
          embeds: [view.embed],
          components: view.row ? [view.row] : [],
          ephemeral: true,
        });
        return;
      }
      case "buy": {
        const subcommand = interaction.options.getSubcommand();
        if (subcommand !== "personal" && subcommand !== "group") {
          throw new AppError("Unknown /buy subcommand.", 400);
        }
        if (subcommand === "personal") {
          await interaction.reply({
            content: "Personal shop purchases are retired. Use /buy group to spend shared group points.",
            ephemeral: true,
          });
          return;
        }
        const config = await this.services.configService.getOrCreate(guildId);
        const itemId = interaction.options.getString("item_id", true);
        const quantity = interaction.options.getInteger("quantity") ?? 1;
        const purchaseMode = subcommand === "group" ? "GROUP" : "INDIVIDUAL";
        const { group, participant } = await this.resolveActiveParticipant({
          guildId,
          discordUserId: interaction.user.id,
          discordUsername: interaction.user.username,
          roleIds,
        });
        const buyGuardOk = await this.enforceChannelGuard({
          guildId,
          interaction,
          activity: "shop",
          participantId: participant.id,
          config,
        });
        if (!buyGuardOk) return;
        await this.services.sanctionService.assertNotSanctioned(participant.id, "CANNOT_BUY", {
          message: "🚫 You are sanctioned and cannot buy from the shop right now.",
        });
        let groupMemberCount: number | undefined;
        if (purchaseMode === "GROUP") {
          const syncedGroupMembers = await this.syncGroupParticipantsFromGuild({
            guildId,
            groupId: group.id,
            roleId: group.roleId,
            guild: interaction.guild,
          });
          groupMemberCount = syncedGroupMembers.count;
        }
        const redemption = await this.services.shopService.redeem({
          guildId,
          participantId: participant.id,
          shopItemId: itemId,
          requestedByUserId: interaction.user.id,
          requestedByUsername: interaction.user.username,
          quantity,
          purchaseMode,
          groupMemberCount,
        });
        let sharedMessageSuffix = "";
        if (purchaseMode === "GROUP") {
          const announcementChannelId = config.redemptionChannelId ?? interaction.channelId;
          const requesterLabel = this.formatUserReference(interaction.user.id, member?.displayName ?? interaction.user.username);
          const groupLabel = this.formatGroupReference(group);
          const posted = announcementChannelId
            ? await this.postListing(
                guildId,
                announcementChannelId,
                `Group purchase request for ${redemption.shopItem.emoji} **${redemption.shopItem.name}** x${redemption.quantity} from ${groupLabel}, requested by ${requesterLabel}.\nRequest ID: \`${redemption.id}\`\n${this.formatGroupPurchaseProgress(redemption.approvals.length, redemption.approvalThreshold ?? 1)} recorded.\nApprove with \`/approve_purchase purchase_id:${redemption.id}\`.`,
              )
            : null;
          if (posted) {
            await this.services.shopService.setApprovalMessage({
              guildId,
              redemptionId: redemption.id,
              channelId: posted.channelId,
              messageId: posted.messageId,
            });
            sharedMessageSuffix = " A shared approval message has been posted for your group.";
          }
        }

        if (redemption.status === "PENDING") {
          const fulfilmentChannelId = config.redemptionChannelId ?? interaction.channelId;
          if (fulfilmentChannelId) {
            const merchantRoleIds = await this.services.roleCapabilityService.listMerchantRoleIds(guildId);
            const posted = await this.postRedemptionFulfilmentNotice({
              channelId: fulfilmentChannelId,
              ownerUserId: redemption.shopItem.ownerUserId,
              merchantRoleIds,
              buyerUserId: interaction.user.id,
              buyerMention: `<@${interaction.user.id}>`,
              shopItemName: redemption.shopItem.name,
              shopItemEmoji: redemption.shopItem.emoji,
              quantity: redemption.quantity,
              redemptionId: redemption.id,
              audience: redemption.shopItem.audience,
              groupName: group.displayName,
              fulfillmentInstructions: redemption.shopItem.fulfillmentInstructions,
            });
            if (posted) {
              await this.services.shopService.setFulfilmentMessage({
                guildId,
                redemptionId: redemption.id,
                channelId: posted.channelId,
                messageId: posted.messageId,
                ownerUserIdAtPurchase: redemption.shopItem.ownerUserId,
              });
            }
          }
        }

        await interaction.editReply({
          content: `Group purchase request created for ${this.formatGroupReference(group)} for ${quantity} item(s). Request ID: ${redemption.id}. ${this.formatGroupPurchaseProgress(redemption.approvals.length, redemption.approvalThreshold ?? 1)} recorded. Group members can approve it with /approve_purchase and spend shared ${config.pointsName} if it passes.${sharedMessageSuffix}`,
        });
        return;
      }
      case "approve_purchase": {
        const config = await this.services.configService.getOrCreate(guildId);
        const purchaseId = interaction.options.getString("purchase_id", true);
        const { group, participant } = await this.resolveActiveParticipant({
          guildId,
          discordUserId: interaction.user.id,
          discordUsername: interaction.user.username,
          roleIds,
        });
        const syncedGroupMembers = await this.syncGroupParticipantsFromGuild({
          guildId,
          groupId: group.id,
          roleId: group.roleId,
          guild: interaction.guild,
        });
        const currentGroupMemberCount = syncedGroupMembers.count;
        const result = await this.services.shopService.approveGroupPurchase({
          guildId,
          redemptionId: purchaseId,
          participantId: participant.id,
          approvedByUserId: interaction.user.id,
          approvedByUsername: interaction.user.username,
          currentGroupMemberCount,
          currentGroupMemberDiscordUserIds: syncedGroupMembers.discordUserIds,
        });

        const progress = this.formatGroupPurchaseProgress(result.approvalsCount, result.threshold);
        const blockingSuffix =
          "blockingGroup" in result && result.blockingGroup
            ? ` ${this.formatGroupReference(group)} does not currently have enough ${config.pointsName}, so the request stays open until more are earned or donated.`
            : "";

        const fullRedemption = result.justExecuted
          ? await this.services.shopService.getRedemption(guildId, result.redemption.id)
          : null;

        if (fullRedemption && fullRedemption.status === "PENDING") {
          const fulfilmentChannelId = config.redemptionChannelId ?? interaction.channelId;
          if (fulfilmentChannelId) {
            const buyerUserId = fullRedemption.requestedByUserId;
            const merchantRoleIds = await this.services.roleCapabilityService.listMerchantRoleIds(guildId);
            const posted = await this.postRedemptionFulfilmentNotice({
              channelId: fulfilmentChannelId,
              ownerUserId: fullRedemption.shopItem.ownerUserId,
              merchantRoleIds,
              buyerUserId,
              buyerMention: `<@${buyerUserId}>`,
              shopItemName: fullRedemption.shopItem.name,
              shopItemEmoji: fullRedemption.shopItem.emoji,
              quantity: fullRedemption.quantity,
              redemptionId: fullRedemption.id,
              audience: fullRedemption.shopItem.audience,
              groupName: fullRedemption.group.displayName,
              fulfillmentInstructions: fullRedemption.shopItem.fulfillmentInstructions,
            });
            if (posted) {
              await this.services.shopService.setFulfilmentMessage({
                guildId,
                redemptionId: fullRedemption.id,
                channelId: posted.channelId,
                messageId: posted.messageId,
                ownerUserIdAtPurchase: fullRedemption.shopItem.ownerUserId,
              });
            }
          }
        }

        const autoFulfilled = fullRedemption?.status === "FULFILLED";
        const fulfilmentNotes = autoFulfilled
          ? fullRedemption?.shopItem.fulfillmentInstructions ?? null
          : null;
        const fulfilmentSuffix = autoFulfilled
          ? ` Fulfilled instantly.${fulfilmentNotes ? ` ${fulfilmentNotes}` : ""}`
          : " The group purchase is now funded and pending fulfilment.";
        await interaction.reply({
          content: result.executed
            ? `Approval recorded for ${this.formatGroupReference(group)}. ${progress}.${fulfilmentSuffix}${blockingSuffix}`
            : `Approval recorded for ${this.formatGroupReference(group)}. ${progress}.${blockingSuffix}`,
          ephemeral: true,
        });
        return;
      }
      case "assignments": {
        await interaction.deferReply();
        const view = await this.buildAssignmentsView({ guildId, ownerId: interaction.user.id, page: 1 });
        if (view.totalEntries === 0) {
          await interaction.editReply({ content: "There are no active assignments right now." });
          return;
        }
        await interaction.editReply({ embeds: [view.embed], components: view.row ? [view.row] : [] });
        return;
      }
      case "submit": {
        await interaction.deferReply({ ephemeral: true });

        const { participant } = await this.resolveActiveParticipant({
          guildId,
          discordUserId: interaction.user.id,
          discordUsername: interaction.user.username,
          roleIds,
        });

        const assignmentIdentifier = interaction.options.getString("assignment", true);
        const note = interaction.options.getString("note") ?? interaction.options.getString("text") ?? "";
        const link = this.normalizeSubmissionLink(interaction.options.getString("link"));
        const text = this.buildSubmissionText(note, link);
        const attachment = interaction.options.getAttachment("media") ?? interaction.options.getAttachment("image");

        const activeAssignments = await this.services.assignmentService.listActive(guildId);
        const assignmentLookup = this.resolveActiveAssignment(activeAssignments, assignmentIdentifier);

        if (assignmentLookup.kind === "missing") {
          await interaction.editReply({
            embeds: [this.buildMissingAssignmentEmbed(assignmentIdentifier, activeAssignments)],
          });
          return;
        }
        if (assignmentLookup.kind === "ambiguous") {
          await interaction.editReply(
            `Multiple active assignments match "${assignmentIdentifier}". Use the assignment ID instead: ${this.formatAssignmentChoices(assignmentLookup.matches)}`,
          );
          return;
        }

        const assignment = assignmentLookup.assignment;

        let imageUrl: string | undefined;
        let imageKey: string | undefined;

        if (attachment) {
          if (!this.isSupportedSubmissionAttachment(attachment.contentType)) {
            await interaction.editReply("Only image or video files are accepted as attachments.");
            return;
          }

          if (attachment.size > 25 * 1024 * 1024) {
            await interaction.editReply("Attachment must be under 25 MB.");
            return;
          }

          if (this.storageService.isConfigured) {
            try {
              const response = await fetch(attachment.url);
              const buffer = Buffer.from(await response.arrayBuffer());
              const result = await this.storageService.upload({
                buffer,
                contentType: attachment.contentType ?? "image/png",
                folder: `submissions/${guildId}`,
                originalFilename: attachment.name ?? undefined,
              });
              imageUrl = result.url;
              imageKey = result.key;
            } catch {
              await interaction.editReply("Failed to upload image. Please try again or contact an admin.");
              return;
            }
          } else {
            imageUrl = attachment.url;
          }
        }

        const replacementPayload = {
          userId: interaction.user.id,
          guildId,
          assignmentId: assignment.id,
          participantId: participant.id,
          text,
          imageUrl,
          imageKey,
          studentDisplay: participant.discordUsername ?? interaction.user.username,
        };
        const existing = await this.services.submissionService.findForParticipantAssignment({
          guildId,
          assignmentId: assignment.id,
          participantId: participant.id,
        });

        if (existing) {
          if (existing.status !== "PENDING") {
            await interaction.editReply(
              `Your submission has already been reviewed (${existing.status}). Contact an admin if you need to resubmit.`,
            );
            return;
          }

          await this.promptSubmissionReplacement(
            async (payload) => interaction.editReply(payload),
            replacementPayload,
            assignment.title,
          );
          return;
        }

        const submission = await this.services.submissionService.create({
          guildId,
          assignmentId: assignment.id,
          participantId: participant.id,
          text,
          imageUrl,
          imageKey,
        });

        await this.broadcastSubmissionToFeed({
          guildId,
          submissionId: submission.id,
          studentUserId: interaction.user.id,
          studentDisplay: submission.participant?.discordUsername ?? interaction.user.username,
          assignmentTitle: submission.assignment.title,
          groupName: submission.group?.displayName ?? "",
          text,
          imageUrl: submission.imageUrl,
        });

        await this.sendSubmissionReceiptToChannel(interaction.channel, {
          action: "received",
          assignmentTitle: submission.assignment.title,
          groupName: submission.group?.displayName,
          studentUserId: interaction.user.id,
        });
        await interaction.deleteReply().catch(() => {});
        return;
      }
      case "submissions": {
        await this.assertCanManageSubmissions(guildId, member ?? null, roleIds);

        const assignmentFilter = interaction.options.getString("assignment");
        const activeAssignments = await this.services.assignmentService.listActive(guildId);

        let assignmentId: string | undefined;
        if (assignmentFilter) {
          const assignmentLookup = this.resolveActiveAssignment(activeAssignments, assignmentFilter);
          if (assignmentLookup.kind === "ambiguous") {
            await interaction.reply({
              content: `Multiple active assignments match "${assignmentFilter}". Use the assignment ID instead: ${this.formatAssignmentChoices(assignmentLookup.matches)}`,
              ephemeral: true,
            });
            return;
          }
          if (assignmentLookup.kind === "resolved") {
            assignmentId = assignmentLookup.assignment.id;
          }
        }

        const submissions = await this.services.submissionService.list(guildId, { assignmentId });
        const recent = submissions.slice(0, 15);

        if (recent.length === 0) {
          await interaction.reply({
            content: assignmentFilter
              ? `No submissions found for "${assignmentFilter}".`
              : "No submissions yet.",
            ephemeral: true,
          });
          return;
        }

        const lines = recent.map((sub) => {
          const status = sub.status === "PENDING" ? "\u23f3" : sub.status === "APPROVED" ? "\u2705" : sub.status === "OUTSTANDING" ? "\u2b50" : "\u274c";
          const name = sub.participant.discordUsername ?? sub.participant.indexId;
          return `${status} \`${sub.id.slice(0, 8)}\` **${sub.assignment.title}** \u2014 ${name} (${sub.group.displayName})`;
        });

        await interaction.reply({
          content: `Recent submissions:\n${lines.join("\n")}`,
          ephemeral: true,
        });
        return;
      }
      case "review_submission": {
        await this.assertCanManageSubmissions(guildId, member ?? null, roleIds);

        const identifier = interaction.options.getString("submission_id", true);
        const status = interaction.options.getString("decision", true) as "APPROVED" | "OUTSTANDING" | "REJECTED";
        const note = interaction.options.getString("note") ?? undefined;
        const target = await this.services.submissionService.resolveIdentifier(guildId, identifier);
        const reviewed = await this.services.submissionService.review({
          guildId,
          submissionId: target.id,
          status,
          reviewNote: note,
          reviewedByUserId: interaction.user.id,
          reviewedByUsername: interaction.user.username,
        });
        const participantName = reviewed.participant.discordUsername ?? reviewed.participant.indexId;

        await interaction.reply({
          content: `Marked \`${reviewed.id.slice(0, 8)}\` as **${reviewed.status}** for **${reviewed.assignment.title}** by ${participantName}.`,
          ephemeral: true,
        });
        return;
      }
      case "missing": {
        await this.assertCanManageSubmissions(guildId, member ?? null, roleIds);

        const summary = await this.services.submissionService.getCompletionSummary(guildId);

        if (summary.length === 0) {
          await interaction.reply({ content: "No active assignments.", ephemeral: true });
          return;
        }

        const lines = summary.map((entry) => {
          const missing = entry.missingParticipants.length;
          const header = `**${entry.assignmentTitle}**: ${entry.submittedCount}/${entry.totalParticipants} submitted`;
          if (missing === 0) {
            return `${header} \u2014 all done!`;
          }
          const names = entry.missingParticipants
            .slice(0, 10)
            .map((p) => `${p.discordUsername ?? p.indexId} (${p.group})`)
            .join(", ");
          const extra = missing > 10 ? ` and ${missing - 10} more` : "";
          return `${header}\n  Missing: ${names}${extra}`;
        });

        await interaction.reply({
          content: lines.join("\n\n"),
          ephemeral: true,
        });
        return;
      }
      case "bet": {
        const amount = interaction.options.getNumber("amount", true);
        const config = await this.services.configService.getOrCreate(guildId);

        const rebuke = this.checkBettingCooldown(
          guildId,
          interaction.user.id,
          config.bettingCooldownSeconds,
        );
        if (rebuke) {
          await interaction.reply(`<@${interaction.user.id}> ${rebuke}`);
          return;
        }

        const { participant } = await this.resolveWalletParticipant({
          guildId,
          discordUserId: interaction.user.id,
          discordUsername: interaction.user.username,
          roleIds,
        });
        const betGuardOk = await this.enforceChannelGuard({
          guildId,
          interaction,
          activity: "betting",
          participantId: participant.id,
          config,
        });
        if (!betGuardOk) return;
        await this.services.sanctionService.assertNotSanctioned(participant.id, "CANNOT_BET", {
          message: "🚫 You are sanctioned and cannot place bets right now.",
        });
        const result = await this.services.bettingService.placeBet({
          guildId,
          actor,
          participantId: participant.id,
          amount,
        });
        this.recordBetPlaced(guildId, interaction.user.id, config.bettingCooldownSeconds);

        if (result.won) {
          await interaction.reply(
            `🎉 **You won!** You bet ${this.formatCurrencyAmount(amount, config)} from your wallet and won. New balance: ${this.formatCurrencyAmount(result.newCurrencyBalance, config)}.`,
          );
        } else {
          await interaction.reply(
            `💸 **You lost!** You bet ${this.formatCurrencyAmount(amount, config)} from your wallet and lost. New balance: ${this.formatCurrencyAmount(result.newCurrencyBalance, config)}.`,
          );
        }
        return;
      }
      case "betstats": {
        const config = await this.services.configService.getOrCreate(guildId);
        const { participant: invokerParticipant } = await this.resolveWalletParticipant({
          guildId,
          discordUserId: interaction.user.id,
          discordUsername: interaction.user.username,
          roleIds,
        }).catch(() => ({ participant: null as null | { id: string } }));
        const betstatsGuardOk = await this.enforceChannelGuard({
          guildId,
          interaction,
          activity: "betting",
          participantId: invokerParticipant?.id ?? null,
          config,
        });
        if (!betstatsGuardOk) return;
        const targetUser = interaction.options.getUser("user") ?? interaction.user;
        const stats = await this.services.bettingService.getStats(guildId, targetUser.id);

        if (stats.totalBets === 0) {
          await interaction.reply(
            targetUser.id === interaction.user.id
              ? "You haven't placed any bets yet."
              : `${targetUser.username} hasn't placed any bets yet.`,
          );
          return;
        }

        const winRate = ((stats.wins / stats.totalBets) * 100).toFixed(1);
        const label = targetUser.id === interaction.user.id ? "Your" : `${targetUser.username}'s`;
        const lines = [
          `📊 **${label} betting stats:**`,
          `Total bets: ${stats.totalBets}`,
          `Wins: ${stats.wins} / Losses: ${stats.losses} (${winRate}% win rate)`,
          `Total won: ${this.formatCurrencyAmount(stats.totalWon, config)}`,
          `Total lost: ${this.formatCurrencyAmount(stats.totalLost, config)}`,
          `Net gain: ${this.formatSignedCurrencyAmount(stats.netGain, config)}`,
        ];

        await interaction.reply(lines.join("\n"));
        return;
      }
      case "luckydraw": {
        await this.handleLuckyDrawStart({ guildId, interaction, member: member ?? null, roleIds });
        return;
      }
      case "kahoot": {
        await this.handleKahoot({ guildId, interaction, member: member ?? null, roleIds });
        return;
      }
      case "fulfil":
      case "cancel_redemption": {
        await this.handleRedemptionSlashAction({
          guildId,
          interaction,
          action: interaction.commandName === "fulfil" ? "fulfil" : "cancel",
          guildMember: member ?? null,
          roleIds,
        });
        return;
      }
      default:
        throw new AppError("Unknown command.", 404);
    }
  }

  private async handleRedemptionSlashAction(params: {
    guildId: string;
    interaction: ChatInputCommandInteraction;
    action: "fulfil" | "cancel";
    guildMember: GuildMember | null;
    roleIds: string[];
  }) {
    const { guildId, interaction, action } = params;
    const redemptionId = interaction.options.getString("redemption_id", true).trim();
    const redemption = await this.services.shopService.getRedemption(guildId, redemptionId);
    if (!redemption) {
      await interaction.reply({ content: "Redemption not found.", ephemeral: true });
      return;
    }

    // Slash invocations from a DM don't carry guild context, so fall back to a
    // direct guild lookup so role-based and capability-based perms still apply.
    let guildMember = params.guildMember;
    let roleIds = params.roleIds;
    if (!guildMember && this.client) {
      const guild = await this.client.guilds.fetch(guildId).catch(() => null);
      const fetched = guild
        ? await guild.members.fetch(interaction.user.id).catch(() => null)
        : null;
      if (fetched) {
        guildMember = fetched;
        roleIds = this.getOrderedRoleIds(fetched);
      }
    }

    const memberPermissions = interaction.memberPermissions ?? guildMember?.permissions ?? null;
    const { isOwner, isStaff, isFulfiller } = await this.checkRedemptionActorPermissions({
      guildId,
      redemption,
      actorUserId: interaction.user.id,
      memberPermissions,
      roleIds,
    });

    if (!isOwner && !isStaff && !isFulfiller) {
      await interaction.reply({
        content: "Only the item owner, fulfiller role, or staff can act on this purchase.",
        ephemeral: true,
      });
      return;
    }

    const nextStatus = action === "fulfil" ? "FULFILLED" : "CANCELED";

    try {
      const { redemption: updated, changed } = await this.services.shopService.updateRedemptionStatus({
        guildId,
        redemptionId,
        status: nextStatus,
        actorUserId: interaction.user.id,
        actorUsername: interaction.user.username,
      });

      if (!changed) {
        await interaction.reply({
          content: `Redemption \`${redemptionId}\` is already **${updated.status}**.`,
          ephemeral: true,
        });
        return;
      }

      const verb = nextStatus === "FULFILLED" ? "Fulfilled" : "Cancelled";
      const refundSuffix = nextStatus === "CANCELED" ? " and refunded" : "";
      const statusLine = `**Status:** ${updated.status} — ${verb}${refundSuffix} by <@${interaction.user.id}> via /${interaction.commandName}.`;

      // Mirror the dashboard flow: dim the buttons on the original notice so
      // it stays in sync with whatever the slash command did.
      if (updated.fulfilmentMessageChannelId && updated.fulfilmentMessageId) {
        await this.clearRedemptionButtons(
          updated.fulfilmentMessageChannelId,
          updated.fulfilmentMessageId,
          statusLine,
        );
      }

      await interaction.reply({
        content: `Redemption \`${redemptionId}\` ${verb.toLowerCase()}${refundSuffix}.`,
        ephemeral: true,
      });
    } catch (error) {
      const message = error instanceof AppError ? error.message : "Failed to update redemption.";
      await interaction.reply({ content: message, ephemeral: true });
    }
  }

  private static readonly LEDGER_ENTRY_LABELS: Record<string, { emoji: string; label: string }> = {
    MESSAGE_REWARD: { emoji: "💬", label: "Message reward" },
    MANUAL_AWARD: { emoji: "🎁", label: "Award" },
    MANUAL_DEDUCT: { emoji: "📉", label: "Deduction" },
    CORRECTION: { emoji: "🛠️", label: "Correction" },
    TRANSFER: { emoji: "🔀", label: "Transfer" },
    DONATION: { emoji: "🎗️", label: "Donation" },
    SHOP_REDEMPTION: { emoji: "🛍️", label: "Shop redemption" },
    ADJUSTMENT: { emoji: "🧮", label: "Adjustment" },
    SUBMISSION_REWARD: { emoji: "📝", label: "Submission reward" },
    BET_WIN: { emoji: "💰", label: "Bet win" },
    BET_LOSS: { emoji: "💸", label: "Bet loss" },
    LUCKYDRAW_WIN: { emoji: "🎰", label: "Lucky draw win" },
  };

  private formatLedgerEntryType(type: string) {
    const mapping = BotRuntime.LEDGER_ENTRY_LABELS[type];
    if (mapping) {
      return `${mapping.emoji} ${mapping.label}`;
    }
    const pretty = type
      .toLowerCase()
      .split("_")
      .map((segment) => (segment.length === 0 ? segment : segment[0]!.toUpperCase() + segment.slice(1)))
      .join(" ");
    return `• ${pretty}`;
  }

  private formatLedgerSplitLine(
    split: CommandLedgerEntry["splits"][number],
    config: GuildConfig,
  ) {
    const deltas = [
      split.pointsDelta === 0 ? null : this.formatSignedPointsAmount(split.pointsDelta, config),
      split.currencyDelta === 0 ? null : this.formatSignedCurrencyAmount(split.currencyDelta, config),
    ].filter((value): value is string => value !== null);
    const amount = deltas.length > 0 ? deltas.join(" / ") : "no change";
    return `**${split.group.displayName}** ${amount}`;
  }

  private buildLedgerEntryField(
    entry: CommandLedgerEntry,
    config: GuildConfig,
    index: number,
  ) {
    const timestamp = Math.floor(new Date(entry.createdAt).getTime() / 1000);
    const name = `#${index} · ${this.formatLedgerEntryType(entry.type)}`;
    const splitLines = entry.splits.map((split) => this.formatLedgerSplitLine(split, config));
    const lines = [`<t:${timestamp}:R>`, ...splitLines];
    const description = entry.description?.trim();
    if (description) {
      lines.push(`> ${this.truncateText(description, LEDGER_DESCRIPTION_MAX)}`);
    }
    const value = this.truncateText(lines.join("\n"), LEDGER_FIELD_VALUE_MAX);
    return { name, value, inline: false };
  }

  private buildLedgerEmbed(
    entries: CommandLedgerEntry[],
    config: GuildConfig,
    page: number,
    offset: number,
  ) {
    const fields = entries.map((entry, index) =>
      this.buildLedgerEntryField(entry, config, offset + index + 1),
    );
    const firstIndex = offset + 1;
    const lastIndex = offset + entries.length;
    return new EmbedBuilder()
      .setColor(LEDGER_EMBED_COLOUR)
      .setTitle("Transaction ledger")
      .setDescription(
        entries.length === 0
          ? `Page ${page} · no entries.`
          : `Page ${page} · showing entries ${firstIndex}–${lastIndex}.`,
      )
      .addFields(fields);
  }

  // Ledger amounts are stored to 6 decimal places; rounding there hides float artefacts such as 0.1 * 3.
  private formatNumber(value: number) {
    return `${Number(value.toFixed(6))}`;
  }

  private formatSignedNumber(value: number) {
    return `${value >= 0 ? "+" : ""}${this.formatNumber(value)}`;
  }

  private formatNamedAmount(amount: number | string, label: string, symbol: string) {
    return `${typeof amount === "number" ? this.formatNumber(amount) : amount} ${label} ${symbol}`;
  }

  private formatPointsAmount(amount: number | string, config: GuildConfig) {
    return this.formatNamedAmount(amount, config.pointsName, config.pointsSymbol);
  }

  private formatCurrencyAmount(amount: number | string, config: GuildConfig) {
    return this.formatNamedAmount(amount, config.currencyName, config.currencySymbol);
  }

  private formatSignedPointsAmount(amount: number, config: GuildConfig) {
    return this.formatPointsAmount(this.formatSignedNumber(amount), config);
  }

  private formatSignedCurrencyAmount(amount: number, config: GuildConfig) {
    return this.formatCurrencyAmount(this.formatSignedNumber(amount), config);
  }

  private truncateText(value: string, maxLength: number) {
    if (value.length <= maxLength) {
      return value;
    }

    return `${value.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
  }

  private buildSlashCommandPayload() {
    return [
      new SlashCommandBuilder().setName("leaderboard").setDescription("Show the group leaderboard."),
      new SlashCommandBuilder().setName("forbes").setDescription("Show the individual wallet leaderboard."),
      new SlashCommandBuilder().setName("balance").setDescription("Show your group points and personal wallet."),
      new SlashCommandBuilder()
        .setName("ledger")
        .setDescription("Show the 10 most recent ledger entries."),
      new SlashCommandBuilder()
        .setName("gofundme")
        .setDescription("Track and donate personal points towards a shared goal.")
        .addSubcommand((sub) =>
          sub
            .setName("status")
            .setDescription("Show the current GoFundMe progress."),
        )
        .addSubcommand((sub) =>
          sub
            .setName("leaderboard")
            .setDescription("Show top GoFundMe donors for the active campaign."),
        )
        .addSubcommand((sub) =>
          sub
            .setName("donate")
            .setDescription("Donate personal points from your wallet.")
            .addNumberOption((option) =>
              option
                .setName("amount")
                .setDescription("Personal points to donate")
                .setRequired(true)
                .setMinValue(0.01),
            ),
        )
        .addSubcommand((sub) =>
          sub
            .setName("set")
            .setDescription("Set the active GoFundMe goal (admin).")
            .addNumberOption((option) =>
              option
                .setName("goal")
                .setDescription("Target points")
                .setRequired(true)
                .setMinValue(0.01),
            )
            .addStringOption((option) =>
              option
                .setName("title")
                .setDescription("Campaign title")
                .setRequired(false),
            ),
        ),
      new SlashCommandBuilder()
        .setName("transfer")
        .setDescription("Send wallet currency to another student.")
        .addUserOption((option) => option.setName("member").setDescription("Recipient").setRequired(true))
        .addNumberOption((option) => option.setName("amount").setDescription("Currency amount").setRequired(true)),
      new SlashCommandBuilder()
        .setName("donate")
        .setDescription("Convert your wallet currency into group points.")
        .addNumberOption((option) => option.setName("amount").setDescription("Currency amount").setRequired(true)),
      new SlashCommandBuilder()
        .setName("award")
        .setDescription("Award group points or participant currency.")
        .addSubcommand((sub) => configureAwardLikeSubcommand(sub, "award:points", "points", "Award group points."))
        .addSubcommand((sub) => configureAwardLikeSubcommand(sub, "award:currency", "currency", "Award participant currency to one member."))
        .addSubcommand((sub) =>
          configureAwardLikeSubcommand(
            sub,
            "award:currencygroup",
            "currencygroup",
            "Award participant currency to every eligible member in selected groups.",
          ),
        )
        .addSubcommand((sub) =>
          configureAwardLikeSubcommand(
            sub,
            "award:currencybulk",
            "currencybulk",
            `Award participant currency to up to ${CURRENCY_BULK_MAX_MEMBERS} listed members.`,
          ),
        ),
      new SlashCommandBuilder()
        .setName("deduct")
        .setDescription("Deduct group points or participant currency.")
        .addSubcommand((sub) => configureAwardLikeSubcommand(sub, "deduct:group", "group", "Deduct group points."))
        .addSubcommand((sub) => configureAwardLikeSubcommand(sub, "deduct:member", "member", "Deduct participant currency from one member."))
        .addSubcommand((sub) =>
          configureAwardLikeSubcommand(
            sub,
            "deduct:mixed",
            "mixed",
            "Deduct group points and participant currency together.",
          ),
        ),
      new SlashCommandBuilder()
        .setName("store")
        .setDescription("Browse the custom shop.")
        .addSubcommand((sub) =>
          sub.setName("personal").setDescription("Personal store is retired; use /store group."),
        )
        .addSubcommand((sub) =>
          sub.setName("group").setDescription("Items buyable with shared group points."),
        ),
      new SlashCommandBuilder()
        .setName("inventory")
        .setDescription("Show the shop items you've bought.")
        .addSubcommand((sub) =>
          sub.setName("personal").setDescription("Items you bought with your wallet currency."),
        )
        .addSubcommand((sub) =>
          sub.setName("group").setDescription("Group purchases you're part of."),
        ),
      new SlashCommandBuilder()
        .setName("buy")
        .setDescription("Buy a shop item.")
        .addSubcommand((sub) =>
          sub
            .setName("personal")
            .setDescription("Personal buys are retired; use /buy group.")
            .addStringOption((option) =>
              option
                .setName("item_id")
                .setDescription("Item to buy — start typing to search by name")
                .setRequired(true)
                .setAutocomplete(true),
            )
            .addIntegerOption((option) => option.setName("quantity").setDescription("Quantity").setRequired(false)),
        )
        .addSubcommand((sub) =>
          sub
            .setName("group")
            .setDescription("Start a group purchase request paid from shared group points.")
            .addStringOption((option) =>
              option
                .setName("item_id")
                .setDescription("Item to buy — start typing to search by name")
                .setRequired(true)
                .setAutocomplete(true),
            )
            .addIntegerOption((option) => option.setName("quantity").setDescription("Quantity").setRequired(false)),
        ),
      new SlashCommandBuilder()
        .setName("approve_purchase")
        .setDescription("Approve a pending group shop purchase.")
        .addStringOption((option) =>
          option.setName("purchase_id").setDescription("Full purchase ID shared by /buy group").setRequired(true),
        ),
      new SlashCommandBuilder()
        .setName("fulfil")
        .setDescription("Mark a shop redemption as fulfilled.")
        .addStringOption((option) =>
          option
            .setName("redemption_id")
            .setDescription("Redemption ID from the fulfilment notice or /inventory")
            .setRequired(true),
        ),
      new SlashCommandBuilder()
        .setName("cancel_redemption")
        .setDescription("Cancel a pending shop redemption and refund the buyer.")
        .addStringOption((option) =>
          option
            .setName("redemption_id")
            .setDescription("Redemption ID from the fulfilment notice or /inventory")
            .setRequired(true),
        ),
      new SlashCommandBuilder()
        .setName("sell")
        .setDescription("Create a marketplace listing.")
        .addStringOption((option) => option.setName("title").setDescription("Listing title").setRequired(true))
        .addStringOption((option) => option.setName("description").setDescription("Listing description").setRequired(true))
        .addIntegerOption((option) => option.setName("quantity").setDescription("Quantity, leave blank for infinite").setRequired(false)),
      new SlashCommandBuilder()
        .setName("submit")
        .setDescription("Submit work for an assignment.")
        .addStringOption((option) =>
          option
            .setName("assignment")
            .setDescription("Pick an active assignment")
            .setRequired(true)
            .setAutocomplete(true),
        )
        .addStringOption((option) =>
          option.setName("note").setDescription("Note or comment shown with your submission").setRequired(false),
        )
        .addStringOption((option) =>
          option.setName("link").setDescription("Optional work link, for example code.tk.sg").setRequired(false),
        )
        .addAttachmentOption((option) =>
          option.setName("media").setDescription("Image or video attachment").setRequired(false),
        ),
      new SlashCommandBuilder()
        .setName("assignments")
        .setDescription("List active assignments you can submit for."),
      new SlashCommandBuilder()
        .setName("submissions")
        .setDescription("View recent submissions (admin).")
        .addStringOption((option) => option.setName("assignment").setDescription("Filter by assignment ID or exact title").setRequired(false)),
      new SlashCommandBuilder()
        .setName("review_submission")
        .setDescription("Review a student submission (staff).")
        .addStringOption((option) =>
          option.setName("submission_id").setDescription("Full submission ID or short prefix from /submissions").setRequired(true),
        )
        .addStringOption((option) =>
          option
            .setName("decision")
            .setDescription("Review outcome")
            .setRequired(true)
            .addChoices(
              { name: "Approve", value: "APPROVED" },
              { name: "Outstanding", value: "OUTSTANDING" },
              { name: "Reject", value: "REJECTED" },
            ),
        )
        .addStringOption((option) => option.setName("note").setDescription("Optional review note").setRequired(false)),
      new SlashCommandBuilder()
        .setName("missing")
        .setDescription("See who hasn't submitted for each assignment (admin)."),
      new SlashCommandBuilder()
        .setName("bet")
        .setDescription("Bet currency in a game of double or nothing.")
        .addNumberOption((option) =>
          option.setName("amount").setDescription("Amount of currency to bet").setRequired(true).setMinValue(1),
        ),
      new SlashCommandBuilder()
        .setName("betstats")
        .setDescription("View betting statistics.")
        .addUserOption((option) =>
          option.setName("user").setDescription("User to check stats for (defaults to yourself)").setRequired(false),
        ),
      new SlashCommandBuilder()
        .setName("luckydraw")
        .setDescription("Start a lucky-draw giveaway. Members click a button to enter; winners are picked randomly.")
        .addStringOption((option) =>
          option
            .setName("duration")
            .setDescription("How long entries stay open (e.g. 30s, 5m, 1 hour, 1d).")
            .setRequired(true),
        )
        .addIntegerOption((option) =>
          option
            .setName("prize")
            .setDescription("Wallet currency awarded to each winner.")
            .setRequired(true)
            .setMinValue(1),
        )
        .addIntegerOption((option) =>
          option
            .setName("winners")
            .setDescription("How many winners to pick (default 1, max 25).")
            .setRequired(false)
            .setMinValue(1)
            .setMaxValue(25),
        )
        .addStringOption((option) =>
          option
            .setName("description")
            .setDescription("Optional flavour text shown on the announcement.")
            .setRequired(false),
        ),
      new SlashCommandBuilder()
        .setName("kahoot")
        .setDescription("Award staggered wallet currency to ranked Kahoot winners.")
        .addIntegerOption((option) =>
          option
            .setName("starting")
            .setDescription("Currency awarded to winner1.")
            .setRequired(true)
            .setMinValue(1),
        )
        .addIntegerOption((option) =>
          option
            .setName("quantum")
            .setDescription("Currency subtracted for each lower rank.")
            .setRequired(true)
            .setMinValue(1),
        )
        .addUserOption((option) =>
          option.setName("winner1").setDescription("First place winner.").setRequired(true),
        )
        .addUserOption((option) =>
          option.setName("winner2").setDescription("Second place winner.").setRequired(false),
        )
        .addUserOption((option) =>
          option.setName("winner3").setDescription("Third place winner.").setRequired(false),
        )
        .addUserOption((option) =>
          option.setName("winner4").setDescription("Fourth place winner.").setRequired(false),
        )
        .addUserOption((option) =>
          option.setName("winner5").setDescription("Fifth place winner.").setRequired(false),
        ),
    ].map((command) => command.toJSON());
  }

  private async registerCommands() {
    if (!this.env.DISCORD_APPLICATION_ID || !this.env.DISCORD_BOT_TOKEN) {
      return;
    }

    const guildIds = new Set<string>();
    if (this.env.DISCORD_GUILD_ID) {
      guildIds.add(this.env.DISCORD_GUILD_ID);
    }
    if (this.client) {
      for (const guildId of this.client.guilds.cache.keys()) {
        guildIds.add(guildId);
      }
    }

    if (guildIds.size === 0) {
      return;
    }

    for (const guildId of guildIds) {
      await this.registerCommandsForGuild(guildId).catch((error) => {
        console.error("Failed to register slash commands for guild", { guildId, error });
      });
    }
  }

  private async registerCommandsForGuild(guildId: string) {
    if (!this.env.DISCORD_APPLICATION_ID || !this.env.DISCORD_BOT_TOKEN) {
      return;
    }

    const rest = new REST({ version: "10" }).setToken(this.env.DISCORD_BOT_TOKEN);
    const commands = this.buildSlashCommandPayload();

    await rest.put(Routes.applicationGuildCommands(this.env.DISCORD_APPLICATION_ID, guildId), {
      body: commands,
    });
  }
}
