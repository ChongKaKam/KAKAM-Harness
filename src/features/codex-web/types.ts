// App Server has its own effort catalog. It differs from the ordinary chat adapters.
export const codexEfforts = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
] as const;
export type CodexEffort = (typeof codexEfforts)[number];
export const codexReviewers = ['user', 'auto_review'] as const;
export type CodexReviewer = (typeof codexReviewers)[number];
export interface CodexOptions {
  model?: string;
  effort?: CodexEffort;
  approvalsReviewer: CodexReviewer;
}
export interface CodexModel {
  id: string;
  name: string;
  isDefault: boolean;
  efforts: CodexEffort[];
  defaultEffort: CodexEffort | null;
}

export interface CodexConnection {
  configured: boolean;
  connected: boolean;
  plan?: string;
  models: CodexModel[];
  error?: string;
}

export interface CodexThread {
  id: string;
  projectId: string;
  title: string;
  updatedAt: string;
  running: boolean;
}

export interface CodexProject {
  id: string;
  name: string;
  archived: boolean;
  updatedAt: string;
  threads: CodexThread[];
}

export interface CodexApproval {
  id: string;
  kind: 'command' | 'file';
  detail: string;
  reason?: string;
}

export interface CodexTurn {
  id: string;
  threadId: string;
  prompt: string;
  response: string;
  model: string | null;
  requestedModel: string | null;
  requestedEffort: CodexEffort | null;
  effort: CodexEffort | null;
  approvalsReviewer: CodexReviewer;
  activity: string[];
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  error: string | null;
  createdAt: string;
  approval?: CodexApproval;
}

export interface CodexHistory {
  turns: CodexTurn[];
  hasMore: boolean;
}

export interface ProjectFile {
  name: string;
  path: string;
  directory: boolean;
  size: number;
}

export interface ProjectListing {
  files: ProjectFile[];
  truncated: boolean;
}
