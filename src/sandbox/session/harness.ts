import type {
  AskReceipt,
  Harness,
  HarnessAddress,
  HarnessAsk,
  HarnessEvent,
  HarnessInput,
  HarnessSession,
  Receipt,
  SubmitOptions
} from "@dynamicagents/agents-core";
import { sessionSandboxName } from "../name.js";

/**
 * The session sandbox as its RPCs take it, typed here rather than through the
 * class: a stub's mapping of the events' JSON is too deep for the checker.
 */
export interface SessionStub {
  submit(
    contextId: string,
    input: HarnessInput,
    options: SubmitOptions
  ): Promise<Receipt>;
  abort(operationId?: string): Promise<void>;
  ask(askId: string, ask: HarnessAsk): Promise<AskReceipt>;
  events(query: { after: number; limit?: number }): Promise<HarnessEvent[]>;
  compact(): Promise<{ compacted: boolean; reason?: string }>;
}

export interface SandboxHarnessOptions {
  /**
   * The CLI whose loop the sandboxes run, as core's `Harness.kind`: an
   * identity keeps the first it is served by and refuses any other.
   */
  kind: string;
  /** The binding of the deployment's `HarnessSessionObject` subclass. */
  namespace: DurableObjectNamespace;
  /**
   * The identity's address: the step agent's binding and name, which is its
   * sessions' `reportTo`.
   */
  identity: HarnessAddress;
}

/**
 * Core's `Harness` over session sandboxes: one per context, named for the
 * identity and the context (`../name.ts` `sessionSandboxName`). What a step
 * agent's `harness()` returns.
 */
export function sandboxHarness(options: SandboxHarnessOptions): Harness {
  return {
    kind: options.kind,
    async session(contextId: string): Promise<HarnessSession> {
      const name = await sessionSandboxName(options.identity, contextId);
      const stub = options.namespace.getByName(name) as unknown as SessionStub;
      return {
        name,
        submit: (input, submit) => stub.submit(contextId, input, submit),
        abort: (operationId) => stub.abort(operationId),
        ask: (askId, ask) => stub.ask(askId, ask),
        events: (query) => stub.events(query),
        compact: () => stub.compact()
      };
    }
  };
}
