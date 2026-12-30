-- Who outside asked for the work, kept when a bot passes the request on to another run.
ALTER TABLE "runs" ADD COLUMN "outsideSource" JSONB;
