-- Back the group-points reaction-reward dedupe with a real uniqueness guarantee,
-- matching ParticipantCurrencyEntry_reaction_externalRef_unique on the currency
-- side. Until now GROUP_POINTS reaction rewards relied on a pre-insert findFirst,
-- so two concurrent deliveries of the same reaction could both pay the group.
-- REACTION_REWARD ledger entries are produced solely by
-- ReactionRewardService.applyReaction, one per (guildId, externalRef).

-- Remove duplicates already left by the race, keeping the lowest id per
-- (guildId, externalRef). Deleting the extra entries cascades to their splits,
-- which rolls back the double-paid points. Without this, CREATE UNIQUE INDEX
-- would abort on dirty production data and block the deploy.
DELETE FROM "LedgerEntry" a
USING "LedgerEntry" b
WHERE a."type" = 'REACTION_REWARD'::"LedgerEntryType"
  AND b."type" = 'REACTION_REWARD'::"LedgerEntryType"
  AND a."externalRef" IS NOT NULL
  AND a."guildId" = b."guildId"
  AND a."externalRef" = b."externalRef"
  AND a."id" > b."id";

CREATE UNIQUE INDEX "LedgerEntry_reaction_reward_dedupe_key"
  ON "LedgerEntry" ("guildId", "externalRef")
  WHERE "type" = 'REACTION_REWARD'::"LedgerEntryType" AND "externalRef" IS NOT NULL;
