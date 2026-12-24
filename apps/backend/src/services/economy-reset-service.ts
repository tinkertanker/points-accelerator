import {
  Prisma,
  type LedgerEntryType,
  type ParticipantCurrencyEntryType,
  type PrismaClient,
} from "@prisma/client";

import { AppError } from "../utils/app-error.js";
import { decimal, decimalToNumber } from "../utils/decimal.js";

import type { AuditService } from "./audit-service.js";

export type ResetActor = {
  userId: string;
  username: string;
};

export type ParticipantImpact = {
  participantId: string;
  discordUserId: string;
  discordUsername: string | null;
  balanceBefore: number;
  delta: number;
  balanceAfter: number;
};

export type GroupImpact = {
  groupId: string;
  displayName: string;
  pointsBefore: number;
  pointsDelta: number;
  pointsAfter: number;
  currencyBefore: number;
  currencyDelta: number;
  currencyAfter: number;
};

export type ReverseEntriesResult = {
  mode: "reverse-entries-since";
  dryRun: boolean;
  scannedParticipantEntries: number;
  scannedGroupEntries: number;
  participantImpact: ParticipantImpact[];
  groupImpact: GroupImpact[];
  totalCurrencyDelta: number;
  totalPointsDelta: number;
  participantCorrectionEntryId: string | null;
  groupCorrectionEntryId: string | null;
};

export type CapBalancesResult = {
  mode: "cap-balances";
  dryRun: boolean;
  participantImpact: ParticipantImpact[];
  groupImpact: GroupImpact[];
  totalCurrencyDelta: number;
  totalPointsDelta: number;
  participantCorrectionEntryId: string | null;
  groupCorrectionEntryId: string | null;
};

export type ModuloBalancesResult = {
  mode: "modulo-balance";
  dryRun: boolean;
  modulus: number;
  participantImpact: ParticipantImpact[];
  groupImpact: GroupImpact[];
  totalCurrencyDelta: number;
  totalPointsDelta: number;
  participantCorrectionEntryId: string | null;
  groupCorrectionEntryId: string | null;
};

export type SetBalancesResult = {
  mode: "set-balances";
  dryRun: boolean;
  participantImpact: ParticipantImpact[];
  groupImpact: GroupImpact[];
  totalCurrencyDelta: number;
  totalPointsDelta: number;
  participantCorrectionEntryId: string | null;
  groupCorrectionEntryId: string | null;
};

export type RescaleBalancesResult = {
  mode: "rescale-balances";
  dryRun: boolean;
  factor: number;
  participantImpact: ParticipantImpact[];
  groupImpact: GroupImpact[];
  totalCurrencyDelta: number;
  totalPointsDelta: number;
  participantCorrectionEntryId: string | null;
  groupCorrectionEntryId: string | null;
};

const PARTICIPANT_REVERSAL_TYPE: ParticipantCurrencyEntryType = "CORRECTION";
const GROUP_REVERSAL_TYPE: LedgerEntryType = "CORRECTION";
// Decimal(18,6) columns can hold up to 999_999_999_999.999999 in absolute
// value (precision 18, scale 6 → 12 integer digits). Splits with a magnitude
// exceeding this overflow Postgres on insert, so we chunk them before write.
const MAX_SPLIT_MAGNITUDE = decimal(999_999_999_999);

// Correction splits stay in Decimal end to end: JS numbers lose digits on
// large or fractional balances and leave residual dust after a reset.
type ParticipantSplit = { participantId: string; currencyDelta: Prisma.Decimal };
type GroupSplit = { groupId: string; pointsDelta: Prisma.Decimal; currencyDelta: Prisma.Decimal };
const ZERO = decimal(0);

export class EconomyResetService {
  public constructor(
    private readonly prisma: PrismaClient,
    private readonly auditService: AuditService,
  ) {}

  /**
   * Reverse every ledger entry of the given types created since `since`,
   * by writing a single CORRECTION entry on each ledger that mirrors the
   * original splits with negated deltas. Bypasses the usual non-negative
   * balance check — a wallet may go negative if the abuser already spent
   * the abused amount.
   */
  public async reverseEntriesByTypeSince(params: {
    guildId: string;
    actor: ResetActor;
    participantTypes?: ParticipantCurrencyEntryType[];
    groupTypes?: LedgerEntryType[];
    since: Date;
    dryRun: boolean;
    note?: string;
  }): Promise<ReverseEntriesResult> {
    if (!params.participantTypes?.length && !params.groupTypes?.length) {
      throw new AppError("Specify at least one entry type to reverse.", 400);
    }
    if (!Number.isFinite(params.since.getTime())) {
      throw new AppError("`since` must be a valid date.", 400);
    }

    return this.prisma.$transaction(async (tx) => {
      if (!params.dryRun) await lockLedgers(tx);
      const participantImpactMap = new Map<string, ParticipantImpact>();
      const groupImpactMap = new Map<string, GroupImpact>();
      let scannedParticipantEntries = 0;
      let scannedGroupEntries = 0;
      const participantSplitsToWrite: ParticipantSplit[] = [];
      const groupSplitsToWrite: GroupSplit[] = [];
      const reversedParticipantEntryIds: string[] = [];
      const reversedGroupEntryIds: string[] = [];

      if (params.participantTypes?.length) {
        const entries = await tx.participantCurrencyEntry.findMany({
          where: {
            guildId: params.guildId,
            type: { in: params.participantTypes },
            createdAt: { gte: params.since },
          },
          include: { splits: { include: { participant: true } } },
        });
        scannedParticipantEntries = entries.length;
        for (const entry of entries) {
          reversedParticipantEntryIds.push(entry.id);
          for (const split of entry.splits) {
            if (split.currencyDelta.isZero()) continue;
            participantSplitsToWrite.push({ participantId: split.participantId, currencyDelta: split.currencyDelta.neg() });
            const delta = -decimalToNumber(split.currencyDelta);
            const existing = participantImpactMap.get(split.participantId);
            if (existing) {
              existing.delta += delta;
            } else {
              participantImpactMap.set(split.participantId, {
                participantId: split.participantId,
                discordUserId: split.participant.discordUserId,
                discordUsername: split.participant.discordUsername,
                balanceBefore: 0,
                delta,
                balanceAfter: 0,
              });
            }
          }
        }
      }

      if (params.groupTypes?.length) {
        const entries = await tx.ledgerEntry.findMany({
          where: {
            guildId: params.guildId,
            type: { in: params.groupTypes },
            createdAt: { gte: params.since },
          },
          include: { splits: { include: { group: true } } },
        });
        scannedGroupEntries = entries.length;
        for (const entry of entries) {
          reversedGroupEntryIds.push(entry.id);
          for (const split of entry.splits) {
            if (split.pointsDelta.isZero() && split.currencyDelta.isZero()) continue;
            groupSplitsToWrite.push({
              groupId: split.groupId,
              pointsDelta: split.pointsDelta.neg(),
              currencyDelta: split.currencyDelta.neg(),
            });
            const pointsDelta = -decimalToNumber(split.pointsDelta);
            const currencyDelta = -decimalToNumber(split.currencyDelta);
            const existing = groupImpactMap.get(split.groupId);
            if (existing) {
              existing.pointsDelta += pointsDelta;
              existing.currencyDelta += currencyDelta;
            } else {
              groupImpactMap.set(split.groupId, {
                groupId: split.groupId,
                displayName: split.group.displayName,
                pointsBefore: 0,
                pointsDelta,
                pointsAfter: 0,
                currencyBefore: 0,
                currencyDelta,
                currencyAfter: 0,
              });
            }
          }
        }
      }

      const participantImpact = Array.from(participantImpactMap.values());
      const groupImpact = Array.from(groupImpactMap.values());

      await this.fillParticipantBalances(tx, participantImpact);
      await this.fillGroupBalances(tx, groupImpact);

      let participantCorrectionEntryId: string | null = null;
      let groupCorrectionEntryId: string | null = null;
      let totalCurrencyDelta = participantImpact.reduce((sum, row) => sum + row.delta, 0);
      let totalPointsDelta = groupImpact.reduce((sum, row) => sum + row.pointsDelta, 0);
      totalCurrencyDelta += groupImpact.reduce((sum, row) => sum + row.currencyDelta, 0);

      if (!params.dryRun) {
        const description = params.note?.trim()
          ? params.note.trim()
          : `Economy reset — reversed entries since ${params.since.toISOString()}`;

        if (participantSplitsToWrite.length > 0) {
          const merged = chunkParticipantSplits(mergeParticipantSplits(participantSplitsToWrite));
          const created = await tx.participantCurrencyEntry.create({
            data: {
              guildId: params.guildId,
              type: PARTICIPANT_REVERSAL_TYPE,
              description,
              createdByUserId: params.actor.userId,
              createdByUsername: params.actor.username,
              splits: {
                create: merged,
              },
            },
          });
          participantCorrectionEntryId = created.id;
        }

        if (groupSplitsToWrite.length > 0) {
          const merged = chunkGroupSplits(mergeGroupSplits(groupSplitsToWrite));
          const created = await tx.ledgerEntry.create({
            data: {
              guildId: params.guildId,
              type: GROUP_REVERSAL_TYPE,
              description,
              createdByUserId: params.actor.userId,
              createdByUsername: params.actor.username,
              splits: {
                create: merged,
              },
            },
          });
          groupCorrectionEntryId = created.id;
        }

        await this.auditService.record({
          guildId: params.guildId,
          actorUserId: params.actor.userId,
          actorUsername: params.actor.username,
          action: "economy.reset.reverse_entries_since",
          entityType: "EconomyReset",
          payload: {
            since: params.since.toISOString(),
            participantTypes: params.participantTypes ?? [],
            groupTypes: params.groupTypes ?? [],
            reversedParticipantEntryIds,
            reversedGroupEntryIds,
            participantCorrectionEntryId,
            groupCorrectionEntryId,
            totalCurrencyDelta,
            totalPointsDelta,
            note: params.note ?? null,
          },
          executor: tx,
        });
      }

      return {
        mode: "reverse-entries-since",
        dryRun: params.dryRun,
        scannedParticipantEntries,
        scannedGroupEntries,
        participantImpact,
        groupImpact,
        totalCurrencyDelta,
        totalPointsDelta,
        participantCorrectionEntryId,
        groupCorrectionEntryId,
      };
    });
  }

  /**
   * Cap every balance above the configured maximum down to that maximum
   * by writing a single CORRECTION entry on each ledger.
   */
  public async capBalances(params: {
    guildId: string;
    actor: ResetActor;
    maxParticipantCurrency?: number;
    maxGroupPoints?: number;
    maxGroupCurrency?: number;
    dryRun: boolean;
    note?: string;
  }): Promise<CapBalancesResult> {
    if (
      params.maxParticipantCurrency === undefined &&
      params.maxGroupPoints === undefined &&
      params.maxGroupCurrency === undefined
    ) {
      throw new AppError("At least one cap value is required.", 400);
    }
    for (const [name, value] of [
      ["maxParticipantCurrency", params.maxParticipantCurrency] as const,
      ["maxGroupPoints", params.maxGroupPoints] as const,
      ["maxGroupCurrency", params.maxGroupCurrency] as const,
    ]) {
      if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
        throw new AppError(`${name} must be a non-negative finite number.`, 400);
      }
    }

    return this.prisma.$transaction(async (tx) => {
      if (!params.dryRun) await lockLedgers(tx);
      const participantImpact: ParticipantImpact[] = [];
      const groupImpact: GroupImpact[] = [];
      const participantSplits: ParticipantSplit[] = [];
      const groupSplits: GroupSplit[] = [];

      if (params.maxParticipantCurrency !== undefined) {
        const cap = decimal(params.maxParticipantCurrency);
        const grouped = await tx.participantCurrencySplit.groupBy({
          by: ["participantId"],
          _sum: { currencyDelta: true },
          where: { participant: { guildId: params.guildId } },
        });
        const exceedingIds = grouped
          .map((row) => ({ id: row.participantId, balance: row._sum.currencyDelta ?? ZERO }))
          .filter((row) => row.balance.greaterThan(cap));
        if (exceedingIds.length > 0) {
          const participants = await tx.participant.findMany({
            where: { id: { in: exceedingIds.map((row) => row.id) } },
            select: { id: true, discordUserId: true, discordUsername: true },
          });
          const participantById = new Map(participants.map((p) => [p.id, p]));
          for (const row of exceedingIds) {
            const participant = participantById.get(row.id);
            if (!participant) continue;
            const delta = cap.minus(row.balance);
            participantSplits.push({ participantId: row.id, currencyDelta: delta });
            participantImpact.push({
              participantId: row.id,
              discordUserId: participant.discordUserId,
              discordUsername: participant.discordUsername,
              balanceBefore: decimalToNumber(row.balance),
              delta: decimalToNumber(delta),
              balanceAfter: decimalToNumber(cap),
            });
          }
        }
      }

      if (params.maxGroupPoints !== undefined || params.maxGroupCurrency !== undefined) {
        const grouped = await tx.ledgerSplit.groupBy({
          by: ["groupId"],
          _sum: { pointsDelta: true, currencyDelta: true },
          where: { group: { guildId: params.guildId } },
        });
        const groupIds = grouped.map((row) => row.groupId);
        const groups = groupIds.length
          ? await tx.group.findMany({ where: { id: { in: groupIds } }, select: { id: true, displayName: true } })
          : [];
        const groupById = new Map(groups.map((g) => [g.id, g]));

        for (const row of grouped) {
          const group = groupById.get(row.groupId);
          if (!group) continue;
          const points = capImpact(row._sum.pointsDelta, params.maxGroupPoints);
          const currency = capImpact(row._sum.currencyDelta, params.maxGroupCurrency);
          if (points.delta.isZero() && currency.delta.isZero()) continue;
          groupSplits.push({ groupId: row.groupId, pointsDelta: points.delta, currencyDelta: currency.delta });
          groupImpact.push(groupImpactRow(row.groupId, group.displayName, points, currency));
        }
      }

      const totals = sumImpact(participantImpact, groupImpact);
      const corrections = params.dryRun
        ? { participantCorrectionEntryId: null, groupCorrectionEntryId: null }
        : await this.writeResetCorrections(tx, {
            guildId: params.guildId,
            actor: params.actor,
            description: params.note?.trim() || "Economy reset — capped balances",
            participantSplits,
            groupSplits,
            auditAction: "economy.reset.cap_balances",
            auditPayload: {
              maxParticipantCurrency: params.maxParticipantCurrency ?? null,
              maxGroupPoints: params.maxGroupPoints ?? null,
              maxGroupCurrency: params.maxGroupCurrency ?? null,
              note: params.note ?? null,
            },
            ...totals,
          });

      return {
        mode: "cap-balances",
        dryRun: params.dryRun,
        participantImpact,
        groupImpact,
        ...totals,
        ...corrections,
      };
    });
  }

  /**
   * Trim every positive balance down to its remainder modulo `modulus`
   * (e.g. modulus=1000 keeps the last 3 digits). Non-positive balances
   * are untouched. Useful for nuking abuse that has inflated balances
   * by orders of magnitude while preserving small legit balances.
   */
  public async moduloBalances(params: {
    guildId: string;
    actor: ResetActor;
    modulus: number;
    applyToParticipantCurrency?: boolean;
    applyToGroupPoints?: boolean;
    applyToGroupCurrency?: boolean;
    dryRun: boolean;
    note?: string;
  }): Promise<ModuloBalancesResult> {
    if (!Number.isFinite(params.modulus) || !Number.isInteger(params.modulus) || params.modulus < 1) {
      throw new AppError("`modulus` must be a positive integer.", 400);
    }
    const anyTarget =
      params.applyToParticipantCurrency || params.applyToGroupPoints || params.applyToGroupCurrency;
    if (!anyTarget) {
      throw new AppError("Select at least one target (participant currency / group points / group currency).", 400);
    }

    return this.prisma.$transaction(async (tx) => {
      if (!params.dryRun) await lockLedgers(tx);
      const participantImpact: ParticipantImpact[] = [];
      const groupImpact: GroupImpact[] = [];
      const participantSplits: ParticipantSplit[] = [];
      const groupSplits: GroupSplit[] = [];

      if (params.applyToParticipantCurrency) {
        const grouped = await tx.participantCurrencySplit.groupBy({
          by: ["participantId"],
          _sum: { currencyDelta: true },
          where: { participant: { guildId: params.guildId } },
        });
        const trimmed = grouped
          .map((row) => ({ id: row.participantId, ...moduloImpact(row._sum.currencyDelta, params.modulus) }))
          .filter((row) => !row.delta.isZero());
        if (trimmed.length > 0) {
          const participants = await tx.participant.findMany({
            where: { id: { in: trimmed.map((row) => row.id) } },
            select: { id: true, discordUserId: true, discordUsername: true },
          });
          const participantById = new Map(participants.map((p) => [p.id, p]));
          for (const row of trimmed) {
            const participant = participantById.get(row.id);
            if (!participant) continue;
            participantSplits.push({ participantId: row.id, currencyDelta: row.delta });
            participantImpact.push({
              participantId: row.id,
              discordUserId: participant.discordUserId,
              discordUsername: participant.discordUsername,
              balanceBefore: decimalToNumber(row.before),
              delta: decimalToNumber(row.delta),
              balanceAfter: decimalToNumber(row.after),
            });
          }
        }
      }

      if (params.applyToGroupPoints || params.applyToGroupCurrency) {
        const grouped = await tx.ledgerSplit.groupBy({
          by: ["groupId"],
          _sum: { pointsDelta: true, currencyDelta: true },
          where: { group: { guildId: params.guildId } },
        });
        const groupIds = grouped.map((row) => row.groupId);
        const groups = groupIds.length
          ? await tx.group.findMany({ where: { id: { in: groupIds } }, select: { id: true, displayName: true } })
          : [];
        const groupById = new Map(groups.map((g) => [g.id, g]));

        for (const row of grouped) {
          const group = groupById.get(row.groupId);
          if (!group) continue;
          const points = moduloImpact(row._sum.pointsDelta, params.applyToGroupPoints ? params.modulus : undefined);
          const currency = moduloImpact(row._sum.currencyDelta, params.applyToGroupCurrency ? params.modulus : undefined);
          if (points.delta.isZero() && currency.delta.isZero()) continue;
          groupSplits.push({ groupId: row.groupId, pointsDelta: points.delta, currencyDelta: currency.delta });
          groupImpact.push(groupImpactRow(row.groupId, group.displayName, points, currency));
        }
      }

      const totals = sumImpact(participantImpact, groupImpact);
      const corrections = params.dryRun
        ? { participantCorrectionEntryId: null, groupCorrectionEntryId: null }
        : await this.writeResetCorrections(tx, {
            guildId: params.guildId,
            actor: params.actor,
            description: params.note?.trim() || `Economy reset — kept balances modulo ${params.modulus}`,
            participantSplits,
            groupSplits,
            auditAction: "economy.reset.modulo_balances",
            auditPayload: {
              modulus: params.modulus,
              applyToParticipantCurrency: params.applyToParticipantCurrency ?? false,
              applyToGroupPoints: params.applyToGroupPoints ?? false,
              applyToGroupCurrency: params.applyToGroupCurrency ?? false,
              note: params.note ?? null,
            },
            ...totals,
          });

      return {
        mode: "modulo-balance",
        dryRun: params.dryRun,
        modulus: params.modulus,
        participantImpact,
        groupImpact,
        ...totals,
        ...corrections,
      };
    });
  }

  /**
   * Multiply selected balances by a factor, writing only the delta needed to
   * reach the scaled value. For example, factor=0.01 turns 10,000 into 100.
   */
  public async rescaleBalances(params: {
    guildId: string;
    actor: ResetActor;
    factor: number;
    applyToParticipantCurrency?: boolean;
    applyToGroupPoints?: boolean;
    applyToGroupCurrency?: boolean;
    dryRun: boolean;
    note?: string;
  }): Promise<RescaleBalancesResult> {
    if (!Number.isFinite(params.factor) || params.factor < 0) {
      throw new AppError("`factor` must be a non-negative finite number.", 400);
    }
    const anyTarget =
      params.applyToParticipantCurrency || params.applyToGroupPoints || params.applyToGroupCurrency;
    if (!anyTarget) {
      throw new AppError("Select at least one target (participant currency / group points / group currency).", 400);
    }

    return this.prisma.$transaction(async (tx) => {
      if (!params.dryRun) await lockLedgers(tx);
      const participantImpact: ParticipantImpact[] = [];
      const groupImpact: GroupImpact[] = [];
      const participantSplits: ParticipantSplit[] = [];
      const groupSplits: GroupSplit[] = [];
      const factor = decimal(params.factor);

      if (params.applyToParticipantCurrency) {
        const grouped = await tx.participantCurrencySplit.groupBy({
          by: ["participantId"],
          _sum: { currencyDelta: true },
          where: { participant: { guildId: params.guildId } },
        });
        const balances = grouped
          .map((row) => ({
            id: row.participantId,
            before: decimal(row._sum.currencyDelta ?? 0),
          }))
          .filter((row) => !row.before.isZero());
        if (balances.length > 0) {
          const participants = await tx.participant.findMany({
            where: { id: { in: balances.map((row) => row.id) } },
            select: { id: true, discordUserId: true, discordUsername: true },
          });
          const byId = new Map(participants.map((p) => [p.id, p]));
          for (const row of balances) {
            const participant = byId.get(row.id);
            if (!participant) continue;
            const after = row.before.mul(factor).toDecimalPlaces(6);
            if (after.equals(row.before)) continue;
            const delta = after.minus(row.before);
            participantSplits.push({ participantId: row.id, currencyDelta: delta });
            participantImpact.push({
              participantId: row.id,
              discordUserId: participant.discordUserId,
              discordUsername: participant.discordUsername,
              balanceBefore: decimalToNumber(row.before),
              delta: decimalToNumber(delta),
              balanceAfter: decimalToNumber(after),
            });
          }
        }
      }

      if (params.applyToGroupPoints || params.applyToGroupCurrency) {
        const grouped = await tx.ledgerSplit.groupBy({
          by: ["groupId"],
          _sum: { pointsDelta: true, currencyDelta: true },
          where: { group: { guildId: params.guildId } },
        });
        const groupIds = grouped.map((row) => row.groupId);
        const groups = groupIds.length
          ? await tx.group.findMany({ where: { id: { in: groupIds } }, select: { id: true, displayName: true } })
          : [];
        const byId = new Map(groups.map((g) => [g.id, g]));

        for (const row of grouped) {
          const group = byId.get(row.groupId);
          if (!group) continue;
          const pointsBeforeDecimal = decimal(row._sum.pointsDelta ?? 0);
          const currencyBeforeDecimal = decimal(row._sum.currencyDelta ?? 0);
          const pointsAfterDecimal = params.applyToGroupPoints
            ? pointsBeforeDecimal.mul(factor).toDecimalPlaces(6)
            : pointsBeforeDecimal;
          const currencyAfterDecimal = params.applyToGroupCurrency
            ? currencyBeforeDecimal.mul(factor).toDecimalPlaces(6)
            : currencyBeforeDecimal;
          const points = {
            before: pointsBeforeDecimal,
            after: pointsAfterDecimal,
            delta: pointsAfterDecimal.minus(pointsBeforeDecimal),
          };
          const currency = {
            before: currencyBeforeDecimal,
            after: currencyAfterDecimal,
            delta: currencyAfterDecimal.minus(currencyBeforeDecimal),
          };
          if (points.delta.isZero() && currency.delta.isZero()) continue;
          groupSplits.push({ groupId: row.groupId, pointsDelta: points.delta, currencyDelta: currency.delta });
          groupImpact.push(groupImpactRow(row.groupId, group.displayName, points, currency));
        }
      }

      const totals = sumImpact(participantImpact, groupImpact);
      const corrections = params.dryRun
        ? { participantCorrectionEntryId: null, groupCorrectionEntryId: null }
        : await this.writeResetCorrections(tx, {
            guildId: params.guildId,
            actor: params.actor,
            description: params.note?.trim() || `Economy reset — rescaled balances by ${params.factor}`,
            participantSplits,
            groupSplits,
            auditAction: "economy.reset.rescale_balances",
            auditPayload: {
              factor: params.factor,
              applyToParticipantCurrency: params.applyToParticipantCurrency ?? false,
              applyToGroupPoints: params.applyToGroupPoints ?? false,
              applyToGroupCurrency: params.applyToGroupCurrency ?? false,
              note: params.note ?? null,
            },
            ...totals,
          });

      return {
        mode: "rescale-balances",
        dryRun: params.dryRun,
        factor: params.factor,
        participantImpact,
        groupImpact,
        ...totals,
        ...corrections,
      };
    });
  }

  /**
   * Set every balance in the selected buckets to a fixed target value
   * (default 0 — i.e. nuke). Writes a single CORRECTION entry per ledger
   * containing one split per affected entity with delta = target - balance.
   */
  public async setBalances(params: {
    guildId: string;
    actor: ResetActor;
    targetParticipantCurrency?: number;
    targetGroupPoints?: number;
    targetGroupCurrency?: number;
    dryRun: boolean;
    note?: string;
  }): Promise<SetBalancesResult> {
    const enabled = [
      ["targetParticipantCurrency", params.targetParticipantCurrency],
      ["targetGroupPoints", params.targetGroupPoints],
      ["targetGroupCurrency", params.targetGroupCurrency],
    ] as const;
    if (enabled.every(([, value]) => value === undefined)) {
      throw new AppError("Select at least one bucket to set.", 400);
    }
    for (const [name, value] of enabled) {
      if (value !== undefined && !Number.isFinite(value)) {
        throw new AppError(`${name} must be a finite number.`, 400);
      }
    }

    return this.prisma.$transaction(async (tx) => {
      if (!params.dryRun) await lockLedgers(tx);
      const participantImpact: ParticipantImpact[] = [];
      const groupImpact: GroupImpact[] = [];
      const participantSplits: ParticipantSplit[] = [];
      const groupSplits: GroupSplit[] = [];

      if (params.targetParticipantCurrency !== undefined) {
        const target = decimal(params.targetParticipantCurrency);
        const grouped = await tx.participantCurrencySplit.groupBy({
          by: ["participantId"],
          _sum: { currencyDelta: true },
          where: { participant: { guildId: params.guildId } },
        });
        const drift = grouped
          .map((row) => ({ id: row.participantId, balance: row._sum.currencyDelta ?? ZERO }))
          .filter((row) => !row.balance.equals(target));
        if (drift.length > 0) {
          const participants = await tx.participant.findMany({
            where: { id: { in: drift.map((row) => row.id) } },
            select: { id: true, discordUserId: true, discordUsername: true },
          });
          const byId = new Map(participants.map((p) => [p.id, p]));
          for (const row of drift) {
            const p = byId.get(row.id);
            if (!p) continue;
            const delta = target.minus(row.balance);
            participantSplits.push({ participantId: row.id, currencyDelta: delta });
            participantImpact.push({
              participantId: row.id,
              discordUserId: p.discordUserId,
              discordUsername: p.discordUsername,
              balanceBefore: decimalToNumber(row.balance),
              delta: decimalToNumber(delta),
              balanceAfter: decimalToNumber(target),
            });
          }
        }
      }

      if (
        params.targetGroupPoints !== undefined ||
        params.targetGroupCurrency !== undefined
      ) {
        const grouped = await tx.ledgerSplit.groupBy({
          by: ["groupId"],
          _sum: { pointsDelta: true, currencyDelta: true },
          where: { group: { guildId: params.guildId } },
        });
        const groupIds = grouped.map((row) => row.groupId);
        const groups = groupIds.length
          ? await tx.group.findMany({ where: { id: { in: groupIds } }, select: { id: true, displayName: true } })
          : [];
        const byId = new Map(groups.map((g) => [g.id, g]));
        for (const row of grouped) {
          const group = byId.get(row.groupId);
          if (!group) continue;
          const points = setImpact(row._sum.pointsDelta, params.targetGroupPoints);
          const currency = setImpact(row._sum.currencyDelta, params.targetGroupCurrency);
          if (points.delta.isZero() && currency.delta.isZero()) continue;
          groupSplits.push({ groupId: row.groupId, pointsDelta: points.delta, currencyDelta: currency.delta });
          groupImpact.push(groupImpactRow(row.groupId, group.displayName, points, currency));
        }
      }

      const totals = sumImpact(participantImpact, groupImpact);
      const corrections = params.dryRun
        ? { participantCorrectionEntryId: null, groupCorrectionEntryId: null }
        : await this.writeResetCorrections(tx, {
            guildId: params.guildId,
            actor: params.actor,
            description: params.note?.trim() || "Economy reset — set balances",
            participantSplits,
            groupSplits,
            auditAction: "economy.reset.set_balances",
            auditPayload: {
              targetParticipantCurrency: params.targetParticipantCurrency ?? null,
              targetGroupPoints: params.targetGroupPoints ?? null,
              targetGroupCurrency: params.targetGroupCurrency ?? null,
              note: params.note ?? null,
            },
            ...totals,
          });

      return {
        mode: "set-balances",
        dryRun: params.dryRun,
        participantImpact,
        groupImpact,
        ...totals,
        ...corrections,
      };
    });
  }

  private async writeResetCorrections(
    tx: Prisma.TransactionClient,
    params: {
      guildId: string;
      actor: ResetActor;
      description: string;
      participantSplits: ParticipantSplit[];
      groupSplits: GroupSplit[];
      auditAction: string;
      auditPayload: Record<string, unknown>;
      totalCurrencyDelta: number;
      totalPointsDelta: number;
    },
  ) {
    let participantCorrectionEntryId: string | null = null;
    let groupCorrectionEntryId: string | null = null;

    const chunkedParticipantSplits = chunkParticipantSplits(params.participantSplits);
    if (chunkedParticipantSplits.length > 0) {
      const created = await tx.participantCurrencyEntry.create({
        data: {
          guildId: params.guildId,
          type: PARTICIPANT_REVERSAL_TYPE,
          description: params.description,
          createdByUserId: params.actor.userId,
          createdByUsername: params.actor.username,
          splits: {
            create: chunkedParticipantSplits,
          },
        },
      });
      participantCorrectionEntryId = created.id;
    }

    const chunkedGroupSplits = chunkGroupSplits(params.groupSplits);
    if (chunkedGroupSplits.length > 0) {
      const created = await tx.ledgerEntry.create({
        data: {
          guildId: params.guildId,
          type: GROUP_REVERSAL_TYPE,
          description: params.description,
          createdByUserId: params.actor.userId,
          createdByUsername: params.actor.username,
          splits: {
            create: chunkedGroupSplits,
          },
        },
      });
      groupCorrectionEntryId = created.id;
    }

    await this.auditService.record({
      guildId: params.guildId,
      actorUserId: params.actor.userId,
      actorUsername: params.actor.username,
      action: params.auditAction,
      entityType: "EconomyReset",
      payload: {
        ...params.auditPayload,
        participantCorrectionEntryId,
        groupCorrectionEntryId,
        totalCurrencyDelta: params.totalCurrencyDelta,
        totalPointsDelta: params.totalPointsDelta,
      },
      executor: tx,
    });

    return { participantCorrectionEntryId, groupCorrectionEntryId };
  }

  private async fillParticipantBalances(
    tx: Prisma.TransactionClient,
    impact: ParticipantImpact[],
  ): Promise<void> {
    if (impact.length === 0) return;
    const grouped = await tx.participantCurrencySplit.groupBy({
      by: ["participantId"],
      _sum: { currencyDelta: true },
      where: { participantId: { in: impact.map((row) => row.participantId) } },
    });
    const balances = new Map(grouped.map((row) => [row.participantId, decimalToNumber(row._sum.currencyDelta)]));
    for (const row of impact) {
      row.balanceBefore = balances.get(row.participantId) ?? 0;
      row.balanceAfter = row.balanceBefore + row.delta;
    }
  }

  private async fillGroupBalances(
    tx: Prisma.TransactionClient,
    impact: GroupImpact[],
  ): Promise<void> {
    if (impact.length === 0) return;
    const grouped = await tx.ledgerSplit.groupBy({
      by: ["groupId"],
      _sum: { pointsDelta: true, currencyDelta: true },
      where: { groupId: { in: impact.map((row) => row.groupId) } },
    });
    const balances = new Map(
      grouped.map((row) => [
        row.groupId,
        { points: decimalToNumber(row._sum.pointsDelta), currency: decimalToNumber(row._sum.currencyDelta) },
      ]),
    );
    for (const row of impact) {
      const before = balances.get(row.groupId) ?? { points: 0, currency: 0 };
      row.pointsBefore = before.points;
      row.pointsAfter = before.points + row.pointsDelta;
      row.currencyBefore = before.currency;
      row.currencyAfter = before.currency + row.currencyDelta;
    }
  }
}

function sumImpact(participantImpact: ParticipantImpact[], groupImpact: GroupImpact[]) {
  return {
    totalCurrencyDelta:
      participantImpact.reduce((sum, row) => sum + row.delta, 0) +
      groupImpact.reduce((sum, row) => sum + row.currencyDelta, 0),
    totalPointsDelta: groupImpact.reduce((sum, row) => sum + row.pointsDelta, 0),
  };
}

/**
 * Balances are read and corrected in one transaction, so a write landing in
 * between would be left out and "set"/"cap" would not be exact. Block
 * concurrent writes to both ledgers (reads still proceed) until the reset
 * commits. The mode conflicts with itself, so two resets also run one at a time.
 */
async function lockLedgers(tx: Prisma.TransactionClient) {
  await tx.$executeRaw`LOCK TABLE "ParticipantCurrencySplit", "LedgerSplit" IN SHARE ROW EXCLUSIVE MODE`;
}

function mergeParticipantSplits(splits: ParticipantSplit[]): ParticipantSplit[] {
  const merged = new Map<string, Prisma.Decimal>();
  for (const split of splits) {
    merged.set(split.participantId, (merged.get(split.participantId) ?? ZERO).plus(split.currencyDelta));
  }
  return Array.from(merged, ([participantId, currencyDelta]) => ({ participantId, currencyDelta })).filter(
    (row) => !row.currencyDelta.isZero(),
  );
}

function mergeGroupSplits(splits: GroupSplit[]): GroupSplit[] {
  const merged = new Map<string, { pointsDelta: Prisma.Decimal; currencyDelta: Prisma.Decimal }>();
  for (const split of splits) {
    const existing = merged.get(split.groupId) ?? { pointsDelta: ZERO, currencyDelta: ZERO };
    merged.set(split.groupId, {
      pointsDelta: existing.pointsDelta.plus(split.pointsDelta),
      currencyDelta: existing.currencyDelta.plus(split.currencyDelta),
    });
  }
  return Array.from(merged, ([groupId, deltas]) => ({ groupId, ...deltas })).filter(
    (row) => !row.pointsDelta.isZero() || !row.currencyDelta.isZero(),
  );
}

type BalanceChange = { before: Prisma.Decimal; after: Prisma.Decimal; delta: Prisma.Decimal };

function balanceChange(before: Prisma.Decimal, after: Prisma.Decimal): BalanceChange {
  return { before, after, delta: after.minus(before) };
}

function moduloImpact(balance: Prisma.Decimal | null, modulus?: number): BalanceChange {
  const before = balance ?? ZERO;
  return balanceChange(before, modulus !== undefined && before.isPositive() ? before.mod(modulus) : before);
}

function capImpact(balance: Prisma.Decimal | null, cap?: number): BalanceChange {
  const before = balance ?? ZERO;
  return balanceChange(before, cap !== undefined && before.greaterThan(cap) ? decimal(cap) : before);
}

function setImpact(balance: Prisma.Decimal | null, target?: number): BalanceChange {
  const before = balance ?? ZERO;
  return balanceChange(before, target !== undefined ? decimal(target) : before);
}

function groupImpactRow(groupId: string, displayName: string, points: BalanceChange, currency: BalanceChange): GroupImpact {
  return {
    groupId,
    displayName,
    pointsBefore: decimalToNumber(points.before),
    pointsDelta: decimalToNumber(points.delta),
    pointsAfter: decimalToNumber(points.after),
    currencyBefore: decimalToNumber(currency.before),
    currencyDelta: decimalToNumber(currency.delta),
    currencyAfter: decimalToNumber(currency.after),
  };
}

/** Takes at most MAX_SPLIT_MAGNITUDE off `remaining`, keeping its sign. */
function nextChunk(remaining: Prisma.Decimal): Prisma.Decimal {
  return remaining.abs().greaterThan(MAX_SPLIT_MAGNITUDE)
    ? MAX_SPLIT_MAGNITUDE.mul(remaining.isNegative() ? -1 : 1)
    : remaining;
}

export function chunkParticipantSplits(splits: ParticipantSplit[]): ParticipantSplit[] {
  const out: ParticipantSplit[] = [];
  for (const split of splits) {
    let remaining = split.currencyDelta;
    while (!remaining.isZero()) {
      const currencyDelta = nextChunk(remaining);
      out.push({ participantId: split.participantId, currencyDelta });
      remaining = remaining.minus(currencyDelta);
    }
  }
  return out;
}

export function chunkGroupSplits(splits: GroupSplit[]): GroupSplit[] {
  const out: GroupSplit[] = [];
  for (const split of splits) {
    let pointsRemaining = split.pointsDelta;
    let currencyRemaining = split.currencyDelta;
    while (!pointsRemaining.isZero() || !currencyRemaining.isZero()) {
      const pointsDelta = nextChunk(pointsRemaining);
      const currencyDelta = nextChunk(currencyRemaining);
      out.push({ groupId: split.groupId, pointsDelta, currencyDelta });
      pointsRemaining = pointsRemaining.minus(pointsDelta);
      currencyRemaining = currencyRemaining.minus(currencyDelta);
    }
  }
  return out;
}
