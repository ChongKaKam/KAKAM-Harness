export interface CodexConnection {
  configured: boolean;
  connected: boolean;
  plan?: string;
  models: { id: string; name: string }[];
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
