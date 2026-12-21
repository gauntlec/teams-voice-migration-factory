-- Watch a run live and stop it (docs/DEPLOYMENT.md "Watching a run live" and "Stopping a run").
-- current_step: the command the worker is running right now ({ command, startedAt }), shown in the Live window; null between
--   commands and once the run ends.
-- stop_requested_at / stop_requested_by: set by Stop on the Deployment page. The worker checks before each command and stops
--   there; the run then ends as 'cancelled'. Nothing is stopped part way through a command.
ALTER TABLE {{SCHEMA}}.deployments
  ADD COLUMN current_step jsonb,
  ADD COLUMN stop_requested_at timestamptz,
  ADD COLUMN stop_requested_by uuid;
