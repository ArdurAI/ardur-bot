-- Whether a run knows something from the owner's notes or files. It then asks before it sends anything out.
ALTER TABLE "runs" ADD COLUMN "readPrivate" BOOLEAN NOT NULL DEFAULT false;
