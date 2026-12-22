export { extractConfiguration, configurationPath } from "./archive.ts";
export type Phase = "plan" | "apply";

export interface PhaseOptions {
  isDestroy?: boolean;
  refresh?: boolean;
  refreshOnly?: boolean;
  minimalRefresh?: boolean;
  targetAddrs?: string[];
  replaceAddrs?: string[];
  allowEmptyApply?: boolean;
}

export interface SavedPlan {
  planKey: string;
  planDigest: string;
  planJsonKey: string;
  // Built-in providers need no lock file. Its empty digest is still pinned.
  lockKey: string | null;
  lockDigest: string;
  platform: string;
  imageDigest: string;
}

export interface PhaseSpec {
  runId: string;
  workspaceId: string;
  receiptId: string;
  phase: Phase;
  boundAt: number;
  timeoutMinutes?: number;
  terraformVersion: string;
  workingDirectory: string;
  instance?: "standard-1" | "standard-2" | "standard-3" | "standard-4";
  token: string;
  gatewayRevision: string;
  managementToken?: string;
  protectedLogs?: boolean;
  // Values that earlier applies received. The runner only masks them in errors.
  // Without this list it must not show the text of an error.
  formerSecrets?: { value: string; hcl: boolean }[];
  configKey: string;
  configDigest: string;
  options: PhaseOptions;
  variables: {
    category: "env" | "terraform";
    key: string;
    value: string;
    hcl: boolean;
    sensitive: boolean;
  }[];
  savedPlan?: SavedPlan;
}

export function phaseTimeoutMs({
  timeoutMinutes,
  phase,
}: Pick<PhaseSpec, "timeoutMinutes" | "phase">) {
  const minutes = timeoutMinutes ?? (phase === "plan" ? 60 : 120);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
    throw new Error("Invalid phase timeout");
  return minutes * 60_000;
}

export interface PhaseResult {
  timing?: { startup?: number; verify?: number; init?: number; execution?: number };
  started: boolean;
  logsIncomplete?: boolean;
  exitCode: number;
  hasChanges: boolean;
  resourceAdditions: number;
  resourceChanges: number;
  resourceDestructions: number;
  resourceReplacements: number;
  resourceImports: number;
  driftedResourceCount?: number;
  driftedResources?: { address: string; type: string; actions: string[] }[];
  savedPlan?: SavedPlan;
  error?: string;
}

export interface PhaseCommand extends PhaseSpec {
  origin: string;
  maxBodyBytes: number;
  relaySecret: string;
  imageDigest: string;
  providers: { epoch: string; aws: boolean; gcp?: { serviceAccount: string } };
}

export { advanceAttempt, startupDeadline, type Attempt, type AttemptEvent } from "./attempt.ts";
