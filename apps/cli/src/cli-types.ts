/** The CLI and the installer exchange only public metadata here. */
export interface BootstrapOptions {
  step: string;
  target: string;
  fingerprint?: string;
  json: boolean;
  dryRun: boolean;
  resume: boolean;
  approve?: string;
  retry?: string;
  flags?: Record<string, string | undefined>;
  confirm?: string;
  deployOnly?: boolean;
  recoveryDir?: string;
  reason?: string;
  account?: string;
  idp?: string;
}

export interface CliStatus {
  phase: string;
  desired: string | null;
  running: string | null;
  blockers: string[];
  nextCommand: string | null;
  message?: string;
  warnings?: string[];
  runId?: string;
  upgradeId?: string;
  changes?: string[];
  files?: string[];
  url?: string;
  instructions?: string;
  login?: {
    account: string;
    team: string;
    idp: string;
    type: string;
  };
  configurationDigest?: string;
  digest?: string;
  fingerprint?: string;
}
