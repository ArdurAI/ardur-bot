-- Whether a message holds text of a run in another chat that knew something from the owner's notes or files.
ALTER TABLE "messages" ADD COLUMN "readPrivate" BOOLEAN NOT NULL DEFAULT false;
