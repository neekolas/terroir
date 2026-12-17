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
}

export interface CliStatus {
  phase: string;
  desired: string | null;
  running: string | null;
  blockers: string[];
  nextCommand: string | null;
  message?: string;
  runId?: string;
  upgradeId?: string;
  changes?: string[];
  digest?: string;
  fingerprint?: string;
}
