-- Groups as call queue agents (Set-CsCallQueue -DistributionLists): the Entra object ids of the distribution lists, mail-enabled
-- security groups and Microsoft 365 groups whose members answer the queue, alongside the people in `agents`.
-- NULL = not managed by Voxshift: the deployment leaves whatever groups Teams has, so a queue designed or imported before this
-- column existed never has its live groups removed. An empty array = no groups (a deployment removes any Teams has).
ALTER TABLE {{SCHEMA}}.build_call_queues
  ADD COLUMN IF NOT EXISTS distribution_lists jsonb;
