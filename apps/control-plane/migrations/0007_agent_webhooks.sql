-- Hosts that an admin allows as receivers of agent webhooks. Empty at first, so
-- no webhook can be added.
CREATE TABLE agent_webhook_hosts (host TEXT PRIMARY KEY) STRICT;
