import type { App } from "./platform";
import { registerOAuth } from "./identity/oauth";
import { registerTrust } from "./identity/trust";
import { registerTeams } from "./identity/teams";
import { registerTokens } from "./identity/tokens";
import { registerAgents } from "./identity/agents";

export {
  agentPerson,
  authenticate,
  delegate,
  revalidate,
  bootstrapStatus,
  issueManagement,
  revokeManagement,
} from "./identity/credentials";
export {
  agentObstacle,
  can,
  canContinue,
  canEverywhere,
  requirePermission,
  permissions,
  visibility,
} from "./identity/authorization";

export function registerIdentity(app: App) {
  registerOAuth(app);
  registerTrust(app);
  registerTeams(app);
  registerTokens(app);
  registerAgents(app);
}
