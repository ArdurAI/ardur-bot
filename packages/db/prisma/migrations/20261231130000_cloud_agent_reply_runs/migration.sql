-- The runs that sent a cloud agent a reply, so the run that reads its result takes over what they knew.
ALTER TABLE "cloud_agents" ADD COLUMN "replyRunIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
