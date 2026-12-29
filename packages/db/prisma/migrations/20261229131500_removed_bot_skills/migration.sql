-- Learned skills and suggestions used to stay tied to a bot after it was removed. Every later check
-- of learned skills then failed. A skill now belongs to its owner and stays off until they turn it on.
UPDATE "agent_skills"
SET "botId" = NULL, "enabled" = FALSE
WHERE "botId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "bots" WHERE "bots"."id" = "agent_skills"."botId");

-- Only a suggestion from a group chat could outlive its bot. Nobody could apply or undo it.
DELETE FROM "learning_proposals"
WHERE NOT EXISTS (SELECT 1 FROM "bots" WHERE "bots"."id" = "learning_proposals"."botId");
