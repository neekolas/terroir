// Only metadata that can be shown to the operator. Never include source tokens,
// signed URLs, variable values, raw state or platform credentials here.
export interface Project {
  id: string;
  name: string;
  isDefault?: boolean;
}
export interface Team {
  id: string;
  name: string;
}
export interface Workspace {
  id: string;
  name: string;
  projectId: string;
  version: string;
  sourceVersion?: string;
  mode: "remote" | "local";
  directory: string;
  stateId: string | null;
  serial?: number;
  bytes?: number;
  warnings: string[];
  blockers: string[];
}
export interface Inventory {
  projects: Project[];
  teams: Team[];
  workspaces: Workspace[];
  warnings: string[];
}
export interface Selection {
  projects: string[];
  workspaces: string[];
  teams: string[];
}
export interface Endpoint {
  origin: string;
  org: string;
  token: string;
}
export type Resource = {
  id: string;
  type: string;
  attributes: Record<string, unknown>;
  relationships?: Record<string, { data?: { id: string } | null }>;
};
export interface Api {
  endpoint: Endpoint;
  get(path: string): Promise<Resource | null>;
  list(path: string): Promise<Resource[]>;
  post(path: string, body?: unknown): Promise<Resource>;
  download(url: string, maxBytes: number): Promise<Uint8Array>;
  upload(url: string, bytes: Uint8Array): Promise<void>;
}
export interface Target {
  id: string;
  name: string;
}
export interface Progress {
  id: string;
  stage: string;
  message?: string;
  bytes?: number;
  sha256?: string;
}
export class MigrationError extends Error {}
