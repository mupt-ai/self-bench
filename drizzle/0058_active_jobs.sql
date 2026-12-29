-- The sidebar polls for active work. Avoid reading historical JSON plans on every poll.
CREATE INDEX evaluations_running ON evaluations (id) WHERE status = 'running' AND deleted_at IS NULL;
--> statement-breakpoint
CREATE INDEX generation_batches_active ON generation_batches (run_id)
WHERE state->>'phase' IN ('preparing', 'discovering', 'authoring', 'exporting', 'cancelling');
