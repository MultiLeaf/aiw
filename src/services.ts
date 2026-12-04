import type { ProjectProfile } from "./profile.js";
import type { ShellRunner } from "./eval/scenarios.js";
import type { EmbeddingProvider } from "./semantic.js";
import type { ProjectScan } from "./scanner.js";
import type { CapabilityRecommendation } from "./recommendations.js";
import type { Interpreter, AiProvider } from "./interpreter.js";
import type { CommandExecutor } from "./vercel-skills.js";
import type { CommandResult, FileSystem } from "./types.js";
import type { PackageSourceLoader } from "./providers.js";
import type { PrivateRegistryClient } from "./team-configuration.js";
import type { PolicyTracking } from "./policy-gate.js";
import type { DecisionProvider } from "./decision.js";
import type { TelemetryClient } from "./observability/telemetry.js";
import type { DashboardHandle } from "./ui/dashboard.js";
import type { AgentOrchestrator } from "./orchestration.js";
import type { GitHubBridgeClient } from "./github-bridge.js";

export interface ProjectScanner {
  scan(root: string): Promise<ProjectScan>;
}

export interface ProfileService {
  profile(root: string): Promise<ProjectProfile>;
}

export interface RecommendationService {
  recommend(profile: ProjectProfile): CapabilityRecommendation[];
}

export interface WorkflowDependencies {
  scanner?: ProjectScanner;
  profiler?: ProfileService;
  recommender?: RecommendationService;
  interpreter?: Interpreter;
  externalSkills?: CommandExecutor;
  packageSources?: PackageSourceLoader;
  selfValidation?: CommandExecutor;
  privateRegistries?: PrivateRegistryClient;
  /** Overrides fetch for `aiw registry --remote` (injected in tests). */
  curatedRegistryFetch?: typeof fetch;
  environment?: Readonly<Record<string, string | undefined>>;
  policyTracking?: PolicyTracking;
  telemetry?: TelemetryClient;
  dashboard?: { start(root: string, port: number): Promise<DashboardHandle> };
  orchestrator?: AgentOrchestrator;
  embeddingProvider?: EmbeddingProvider;
  aiProvider?: AiProvider;
  decisionProvider?: DecisionProvider;
  /** Overrides shell execution for git signal collection in `aiw evaluate`. */
  runShell?: ShellRunner;
  /** Interactive prompt callback for guided flows (`aiw setup`, `aiw next --run`). */
  prompt?: (question: string) => Promise<string>;
  /** Overrides GitHub CLI (`gh`) calls for `aiw task start --issue` and `aiw pr --open`. */
  github?: GitHubBridgeClient;
}

export interface WorkflowService {
  execute(args: string[], root: string, fs: FileSystem): Promise<CommandResult>;
}

export type ServiceFactory<T> = (dependencies: WorkflowDependencies) => T;
