-- Files a person changed in the saved home while the computer slept. It takes them over when it wakes.
ALTER TABLE "computers" ADD COLUMN "homeEditedPaths" TEXT[] DEFAULT ARRAY[]::TEXT[];
