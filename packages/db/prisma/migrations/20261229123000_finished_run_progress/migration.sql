-- The saved progress of a turn lets an interrupted run continue. A finished, failed or
-- cancelled run never continues, and its progress can be large, so every path that ends a
-- run drops it here.
CREATE FUNCTION drop_finished_run_progress() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."turnCheckpoint" := NULL;
  RETURN NEW;
END;
$$;
CREATE TRIGGER drop_finished_run_progress BEFORE INSERT OR UPDATE ON "runs"
FOR EACH ROW WHEN (NEW."turnCheckpoint" IS NOT NULL AND NEW.status IN ('completed', 'failed', 'cancelled'))
EXECUTE FUNCTION drop_finished_run_progress();

UPDATE "runs" SET "turnCheckpoint" = NULL
WHERE "turnCheckpoint" IS NOT NULL AND status IN ('completed', 'failed', 'cancelled');
