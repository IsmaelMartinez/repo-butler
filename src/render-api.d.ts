// Hand-written types for src/render-api.js (package export `repo-butler/render`).
// A cross-repo contract (ADR-018): keep these declarations and the module's
// exports in step; render-api.test.js fails when their names diverge. Shapes
// below are the fields the renderers read; objects may carry more.

export interface ClientOptions {
  /** Strip the repo segment from logs and error messages, and drop response bodies. */
  redactPaths?: boolean;
  /** Throw (status-less) instead of waiting longer than this for a rate limit. Default: no cap. */
  maxRateLimitWaitSec?: number;
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  params?: Record<string, string | number | boolean | null | undefined>;
}

export interface GitHubClient {
  request<T = any>(path: string, options?: RequestOptions): Promise<T>;
  paginate<T = any>(path: string, options?: { params?: RequestOptions['params']; max?: number; until?: (page: T[]) => boolean }): Promise<T[]>;
  getFileContent(owner: string, repo: string, filePath: string, options?: { ref?: string }): Promise<string | null>;
  listDir(owner: string, repo: string, dirPath: string, options?: { ref?: string }): Promise<string[]>;
  [method: string]: unknown;
}

/** Raw repository object as returned by GitHub's repo listing endpoints. */
export interface RawGitHubRepo {
  id?: number;
  full_name?: string;
  name: string;
  description?: string | null;
  language?: string | null;
  stargazers_count?: number;
  forks_count?: number;
  open_issues_count?: number;
  pushed_at?: string;
  archived?: boolean;
  fork?: boolean;
  license?: { spdx_id?: string | null } | null;
  homepage?: string | null;
  has_issues?: boolean;
  default_branch?: string;
  topics?: string[];
  private?: boolean;
  visibility?: string;
  [key: string]: unknown;
}

export interface PortfolioRepo {
  id: number | undefined;
  full_name: string | undefined;
  name: string;
  description: string | null | undefined;
  language: string | null | undefined;
  languages: Record<string, number> | null;
  stars: number | undefined;
  forks: number | undefined;
  open_issues: number | undefined;
  pushed_at: string | undefined;
  archived: boolean | undefined;
  fork: boolean | undefined;
  license: string | null;
  homepage: string | null;
  has_issues: boolean | undefined;
  default_branch: string | undefined;
  topics: string[];
  private: boolean;
  visibility: string;
}

/** Per-repo details. Tri-state fields use null for "could not be read". */
export interface RepoDetails {
  commits?: number;
  weekly?: number[];
  license?: string;
  ci?: number | null;
  communityHealth?: number | null;
  vulns?: unknown;
  codeScanning?: unknown;
  secretScanning?: unknown;
  ciPassRate?: number | null;
  /** Open issues, PRs excluded; null when the listing failed (unknown), 0 when issues are disabled. */
  open_issues?: number | null;
  open_bugs?: number | null;
  open_prs?: number | null;
  sbom?: { count: number; packages: Array<{ id: string; name: string; version: string | null; purl: string | null; license: string | null }> } | null;
  released_at?: string | null;
  libyear?: unknown;
  autofix?: { enabled: boolean; paused: boolean } | null;
  traffic?: unknown;
  [key: string]: unknown;
}

/** Keyed by repo name, plus `_cachedRepos` (names served from the cache). */
export type PortfolioDetails = Record<string, RepoDetails> & { _cachedRepos?: string[] };

export interface FetchPortfolioDetailsOptions {
  /** The data branch's repo cache; pass null (the default) for no cache. */
  cache?: object | null;
  /** false skips libyear entirely: no package-registry requests. Default true. */
  libyear?: boolean;
  /** Max GitHub requests in flight. Positive integer or Infinity (default). */
  concurrency?: number;
  /** false derives `commits` from stats/participation instead of /search/commits. Default true. */
  commitsFromSearch?: boolean;
}

export interface DependencyInventory {
  commonDeps: Array<{ name: string; repoCount: number; licenses: string[] }>;
  sharedDepsTotal: number;
  licenseFlags: Array<{ repo: string; dep: string; license: string; level: 'high' | 'low' }>;
  totalUnique: number;
  reposWithSBOM: number;
  repoSummaries: Record<string, { depCount: number; licenseFlags: Array<{ name: string; license: string; level: 'high' | 'low' }> }>;
}

export interface PortfolioReportInput {
  owner: string;
  portfolio: { repos: PortfolioRepo[]; [key: string]: unknown };
  details: PortfolioDetails;
  depInventory?: DependencyInventory | null;
  config?: object | null;
  governanceFindings?: object[] | null;
  /** Repos governance could not read; any entry withholds the all-clear. */
  governanceUnread?: string[];
  priorPortfolio?: object | null;
  priorAutofixNotDrivenCount?: number | null;
}

export function createClient(token: string, options?: ClientOptions): GitHubClient;

export function toPortfolioRepo(raw: RawGitHubRepo, languages?: Record<string, number> | null): PortfolioRepo;

export function fetchPortfolioDetails(
  gh: GitHubClient,
  owner: string,
  repos: PortfolioRepo[],
  options?: FetchPortfolioDetailsOptions,
): Promise<PortfolioDetails>;

export function analyzeDependencyInventory(details: PortfolioDetails): DependencyInventory;

/** Full portfolio dashboard page (HTML string). */
export function generatePortfolioReport(input: PortfolioReportInput): string;

/** Weekly digest page (HTML string). */
export function generateDigestReport(owner: string, repos: PortfolioRepo[], repoDetails: PortfolioDetails): string;

/** Lightweight per-repo card page (HTML string). */
export function generateLightRepoReport(
  owner: string,
  repo: PortfolioRepo,
  details: RepoDetails | undefined,
  options?: { degraded?: boolean },
): string;
