/**
 * `@dynamicagents/agents-plugins/sandbox` — a container whose disk is the checkout,
 * driven from a Durable Object through `agents`' `ContainerHarness`, and the
 * harness session that runs a CLI in one.
 *
 * The README has the model. The daemon an image runs is the separate,
 * Node-only `@dynamicagents/agents-plugins/sandbox/daemon`.
 */
export {
  SandboxObjectBase,
  type CheckoutRecord,
  type ExecResult,
  type SandboxObjectConfig,
  type SnapshotSeed
} from "./object.js";
export {
  HarnessSessionObject,
  type HarnessSessionConfig,
  type SessionFileRead
} from "./session/object.js";
export {
  sandboxHarness,
  type SandboxHarnessOptions,
  type SessionStub
} from "./session/harness.js";
export { sessionEgress, type SessionToolServer } from "./session/egress.js";
export {
  DEFAULT_GATEWAY,
  forwardToGateway,
  type GatewayRoute
} from "./gateway.js";
export {
  COMPACT_INPUT,
  COMPACT_OPERATION_PREFIX,
  CONTROL_SESSION,
  CONTROL_WAKE,
  EGRESS_READY,
  RUN_DIR,
  SANDBOX_CONTRACT,
  SESSION_HOST,
  SESSION_PATHS
} from "./constants.js";
export { SANDBOX_ROOT } from "./workspace.js";
export {
  AGENT_GID,
  AGENT_HOME,
  AGENT_UID,
  AGENT_USER,
  agentEnv,
  asAgent,
  asUser,
  userEnv,
  type SandboxUser
} from "./agent-exec.js";
export {
  sandboxName,
  sandboxNameFromRuntime,
  sandboxRepoOf,
  SANDBOX_RUNTIME_KEY,
  sessionSandboxName
} from "./name.js";
export {
  DEFAULT_EXEC_TIMEOUT_MS,
  sandboxExec,
  type SandboxExecConfig,
  type SandboxExecHost
} from "./exec.js";
export {
  CREDENTIAL_HEADERS,
  egressPlan,
  forward,
  sandboxEgress,
  type EgressCall,
  type EgressPlan,
  type SandboxEgressRule
} from "./egress.js";
export {
  deriveAdvisories,
  renderAdvisory,
  sessionAdvisory,
  shapeOf,
  type AdvisoryAudience,
  type AdvisoryShape,
  type SandboxAdvisory
} from "./advisory.js";
export {
  DEFAULT_INSTALL_PLAN,
  resolveInstallCommand,
  type InstallPlan,
  type InstallRule,
  type InstallState
} from "./install-plan.js";
export { DirectoryBackupGateway } from "@cloudflare/sandbox";
