-- Back the group-points reaction-reward dedupe with a real uniqueness guarantee,
-- matching ParticipantCurrencyEntry_reaction_externalRef_unique on the currency
-- side. Until now GROUP_POINTS reaction rewards relied on a pre-insert findFirst,
-- so two concurrent deliveries of the same reaction could both pay the group.
-- REACTION_REWARD ledger entries are produced solely by
-- ReactionRewardService.applyReaction, one per (guildId, externalRef).

-- Duplicates already left by the race stay in the ledger (it is append-only).
-- For each one after the earliest per (guildId, externalRef), write a CORRECTION
-- entry that reverses its splits, then move the duplicate's externalRef aside so
-- the unique index can be created. Ids are derived from the duplicate's id, so
-- the statements are idempotent.
CREATE TEMP TABLE "reaction_reward_duplicates" AS
SELECT a."id", a."guildId", a."externalRef"
FROM "LedgerEntry" a
WHERE a."type" = 'REACTION_REWARD'::"LedgerEntryType"
  AND a."externalRef" IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM "LedgerEntry" b
    WHERE b."type" = 'REACTION_REWARD'::"LedgerEntryType"
      AND b."guildId" = a."guildId"
      AND b."externalRef" = a."externalRef"
      AND b."id" < a."id"
  );

INSERT INTO "LedgerEntry" ("id", "guildId", "type", "description", "createdByUserId", "createdByUsername", "externalRef", "createdAt")
SELECT
  'reaction_dedupe_' || md5(d."id"),
  d."guildId",
  'CORRECTION'::"LedgerEntryType",
  'Reverse duplicate reaction reward paid twice for ' || d."externalRef",
  NULL,
  NULL,
  'reaction-dedupe:' || d."id",
  NOW()
FROM "reaction_reward_duplicates" d
WHERE NOT EXISTS (
  SELECT 1 FROM "LedgerEntry" existing WHERE existing."id" = 'reaction_dedupe_' || md5(d."id")
);

INSERT INTO "LedgerSplit" ("id", "entryId", "groupId", "pointsDelta", "currencyDelta", "createdAt")
SELECT
  'reaction_dedupe_split_' || md5(s."id"),
  'reaction_dedupe_' || md5(d."id"),
  s."groupId",
  -s."pointsDelta",
  -s."currencyDelta",
  NOW()
FROM "reaction_reward_duplicates" d
JOIN "LedgerSplit" s ON s."entryId" = d."id"
WHERE NOT EXISTS (
  SELECT 1 FROM "LedgerSplit" existing WHERE existing."id" = 'reaction_dedupe_split_' || md5(s."id")
);

UPDATE "LedgerEntry" e
SET "externalRef" = d."externalRef" || ':duplicate:' || d."id"
FROM "reaction_reward_duplicates" d
WHERE e."id" = d."id";

DROP TABLE "reaction_reward_duplicates";

CREATE UNIQUE INDEX "LedgerEntry_reaction_reward_dedupe_key"
  ON "LedgerEntry" ("guildId", "externalRef")
  WHERE "type" = 'REACTION_REWARD'::"LedgerEntryType" AND "externalRef" IS NOT NULL;
