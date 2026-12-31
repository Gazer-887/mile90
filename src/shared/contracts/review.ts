export type ReviewTarget =
  | { kind: 'uncommitted' }
  | { kind: 'baseBranch'; baseBranch: string }
  | { kind: 'commit'; sha: string }
  | { kind: 'custom'; instructions: string; includeUncommittedDiff?: boolean };

export type ReviewPriority = 'P0' | 'P1' | 'P2' | 'P3';

export type ReviewFindingStatus = 'open' | 'sent_to_fix' | 'dismissed';

export interface ReviewCodeLocation {
  filePath: string;
  startLine: number;
  endLine: number;
}

export interface ReviewFinding {
  id: string;
  title: string;
  body: string;
  priority: ReviewPriority;
  confidence: number;
  codeLocation: ReviewCodeLocation | null;
  status: ReviewFindingStatus;
}

export type ReviewFindingInput = Omit<ReviewFinding, 'id' | 'status'>;

export type ReviewVerdict = 'pass' | 'comment' | 'request_changes';

export interface CodeReviewReport {
  id: string;
  sessionId: string;
  workspaceRoot: string;
  target: ReviewTarget;
  model: { providerId: string; modelId: string };
  overallVerdict: ReviewVerdict;
  overallExplanation: string;
  overallConfidence: number;
  findings: ReviewFinding[];
  rawFallbackText?: string;
  headSha?: string | null;
  dirtyDigest?: string | null;
  truncatedFiles?: string[];
  createdAt: string;
}

export type ReviewProgressPhase =
  | 'collecting_diff'
  | 'inspecting'
  | 'finalizing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface ReviewProgressEvent {
  reviewId: string;
  sessionId: string;
  phase: ReviewProgressPhase;
  stepCount?: number;
  message?: string;
  report?: CodeReviewReport;
  error?: string;
}

export interface ReviewGitDiffBundle {
  isGitRepo: boolean;
  repoTopLevel: string | null;
  headSha: string | null;
  dirtyDigest: string | null;
  branch: string | null;
  summary: string;
  /** 宿主采集阶段的原始统计摘要，供后续界面展示。 */
  statSummary?: string;
  diffText: string;
  /** 工作区相对路径（POSIX 分隔符），与 diffText 的顺序一致。 */
  changedFiles?: string[];
  truncatedFiles: string[];
  omittedBinaryFiles: string[];
  untrackedFiles: string[];
}

export interface ReviewGitCommitSummary {
  sha: string;
  shortSha: string;
  subject: string;
  authoredAt: string;
}

export interface ReviewGitContext {
  isGitRepo: boolean;
  branch: string | null;
  defaultBaseBranch: string | null;
  branches: string[];
  recentCommits: ReviewGitCommitSummary[];
  hasUncommitted: boolean;
  dirtyDigest?: string;
}

export interface ReviewStartBridgeInput {
  sessionId: string;
  target: ReviewTarget;
  model?: { providerId: string; modelId: string };
  replyLocale?: ReviewReplyLocale;
}

export type ReviewReplyLocale = 'zh-CN' | 'en-US';

export const CODE_REVIEW_STATE_KEY_PREFIX = 'session:codeReview.v1:';

export function codeReviewStateKey(sessionId: string): string {
  return `${CODE_REVIEW_STATE_KEY_PREFIX}${sessionId}`;
}
