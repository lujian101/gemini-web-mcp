import { randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ApprovalDecision, ActivityPromptSnapshot } from "./approval-explanation.js";

export type DesktopOperation = "desktop_observe" | "desktop_control";
export type DesktopGuardStage = "before_enqueue" | "before_approval" | "before_forward";
export type DesktopWindowInspection = {
  approvalVisible: boolean;
  hubWindows: readonly { x: number; y: number; width: number; height: number }[];
  foreground: { processName: string; title: string } | null;
  protectedTarget?: boolean;
};

/** The before_enqueue stage returns approval visibility synchronously, without a native query. */
export type DesktopWindowInspector = (request: {
  stage: DesktopGuardStage;
  operation: DesktopOperation;
  serverId: string;
  tool: string;
  args: Readonly<Record<string, unknown>>;
}) => DesktopWindowInspection | null | Promise<DesktopWindowInspection | null>;

export type DesktopControlBlockReason =
  | "unavailable" | "frozen" | "protected" | "changed" | "tool_disabled"
  | "revoked" | "expired" | "stopped" | "disconnected" | "cancelled";

/** Finer machine-readable cause for a protected-window block; never contains raw argument values. */
export type DesktopBlockDetail =
  | "foreground_hub"
  | "foreground_gemini"
  | "argument_target"
  | "argument_point"
  | "protected_target";

export class DesktopControlBlock extends Error {
  constructor(
    readonly code: DesktopControlBlockReason,
    readonly guardStage?: DesktopGuardStage,
    readonly detail?: DesktopBlockDetail,
  ) {
    super(code);
  }
}

interface DesktopScope {
  serverId: string;
  pairingId: string;
}

interface TimedGrant extends DesktopScope {
  id: string;
  issuedAt: number;
  expiresAt: number;
  minutes: number;
}

export type DesktopGrantView = Omit<TimedGrant, "pairingId"> & { pairingTag: string };

export interface DesktopPermissionsView {
  inspectionConfigured: boolean;
  grant: DesktopGrantView | null;
  observations: DesktopScope[];
  pairings: { id: string; tag: string }[];
}

export interface DesktopApproval {
  decision: ApprovalDecision;
  waitMs: number;
  prompt: ActivityPromptSnapshot;
}

export type DesktopPermission =
  | { kind: "timed"; grant: DesktopGrantView }
  | { kind: "observation" };

export interface DesktopCallOutcome {
  answer?: DesktopApproval;
  used?: DesktopPermission;
  issued?: DesktopPermission;
  result?: CallToolResult;
  block?: DesktopControlBlockReason;
  blockDetail?: DesktopBlockDetail;
  guardStage?: DesktopGuardStage;
  failed?: boolean;
  forwarded: boolean;
}

interface DesktopCall extends DesktopScope {
  operation: DesktopOperation;
  minutes: number;
  signal: AbortSignal;
  isCurrentCaller: () => boolean;
  validateAdmission: (stage: DesktopGuardStage) => void;
  validate: (stage: "before_approval" | "before_forward") => Promise<void>;
  approve: (prepare: () => boolean) => Promise<DesktopApproval | undefined>;
  forward: (signal: AbortSignal, validateForward: () => Promise<void>, beforeSend: () => void) => Promise<CallToolResult>;
}

const sameScope = (left: DesktopScope, right: DesktopScope) =>
  left.serverId === right.serverId && left.pairingId === right.pairingId;
const scopeKey = ({ serverId, pairingId }: DesktopScope) => JSON.stringify([serverId, pairingId]);

function grantView({ pairingId, ...grant }: TimedGrant): DesktopGrantView {
  return { ...grant, pairingTag: pairingId.slice(0, 8) };
}

/** The single queue and memory-only permissions shared by the Hub's stateless MCP requests. */
export class DesktopControl {
  private queue = Promise.resolve();
  private activeDispatch?: Promise<void>;
  private grant?: TimedGrant;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly observations = new Map<string, DesktopScope>();
  private readonly requests = new Map<DesktopCall, AbortController>();

  constructor(private readonly changed: () => void, private readonly now = Date.now) {}

  snapshot() {
    this.expire();
    return {
      grant: this.grant ? grantView(this.grant) : null,
      observations: [...this.observations.values()].map(scope => ({ ...scope })),
    };
  }

  setObservation(scope: DesktopScope, enabled: boolean): void {
    if (enabled) {
      this.observations.set(scopeKey(scope), { serverId: scope.serverId, pairingId: scope.pairingId });
    } else {
      this.observations.delete(scopeKey(scope));
      this.cancel(call => sameScope(call, scope) && call.operation === "desktop_observe", "revoked");
    }
    this.notify();
  }

  revoke(id: string): boolean {
    this.expire();
    if (this.grant?.id !== id) return false;
    this.dropGrant("revoked");
    return true;
  }

  invalidateServer(serverId: string): void {
    this.invalidate(scope => scope.serverId === serverId, "changed");
  }

  retainPairings(pairings: ReadonlySet<string>): void {
    this.invalidate(scope => !pairings.has(scope.pairingId), "disconnected");
    this.cancel(call => !call.isCurrentCaller(), "disconnected");
  }

  stop(): void {
    this.invalidate(() => true, "stopped");
  }

  get pendingDispatch(): Promise<void> | undefined {
    return this.activeDispatch;
  }

  run(call: DesktopCall): Promise<DesktopCallOutcome> {
    try {
      call.validateAdmission("before_enqueue");
    } catch (error) {
      if (error instanceof DesktopControlBlock) {
        return Promise.resolve({
          forwarded: false,
          block: error.code,
          ...(error.detail ? { blockDetail: error.detail } : {}),
          guardStage: error.guardStage,
        });
      }
      return Promise.resolve({ forwarded: false, failed: true });
    }
    this.expire();
    const controller = new AbortController();
    this.requests.set(call, controller);
    const cancel = () => controller.abort(call.signal.reason);
    if (call.signal.aborted) cancel();
    else call.signal.addEventListener("abort", cancel, { once: true });
    const result = this.queue.then(() => this.runTurn(call, controller.signal));
    this.queue = result.then(() => undefined, () => undefined);
    return result.finally(() => {
      this.requests.delete(call);
      call.signal.removeEventListener("abort", cancel);
    });
  }

  private async runTurn(call: DesktopCall, signal: AbortSignal): Promise<DesktopCallOutcome> {
    const outcome: DesktopCallOutcome = { forwarded: false };
    const check = () => {
      this.expire();
      signal.throwIfAborted();
      if (!call.isCurrentCaller()) throw new DesktopControlBlock("disconnected");
    };
    let timed: TimedGrant | undefined;
    let observed = false;
    const selectPermission = () => {
      timed = this.grant && sameScope(this.grant, call) ? this.grant : undefined;
      observed = !timed && call.operation === "desktop_observe" && this.observations.has(scopeKey(call));
      if (timed) outcome.used = { kind: "timed", grant: grantView(timed) };
      else if (observed) outcome.used = { kind: "observation" };
    };
    let releaseDispatch: (() => void) | undefined;
    try {
      check();
      await call.validate("before_approval");
      check();
      call.validateAdmission("before_approval");
      selectPermission();
      if (!outcome.used) {
        outcome.answer = await call.approve(() => {
          check();
          call.validateAdmission("before_approval");
          selectPermission();
          return !outcome.used;
        });
        check();
        const decision = outcome.answer?.decision;
        if (!outcome.used && decision !== "allow_once" &&
            !(call.operation === "desktop_control" && decision === "allow_desktop_control_timed") &&
            !(call.operation === "desktop_observe" && decision === "allow_desktop_observe_session")) {
          return outcome;
        }
      }
      outcome.result = await call.forward(signal, () => call.validate("before_forward"), () => {
        check();
        call.validateAdmission("before_forward");
        if (timed && this.grant !== timed) throw new DesktopControlBlock("revoked");
        if (observed && !this.observations.has(scopeKey(call))) throw new DesktopControlBlock("revoked");
        if (outcome.answer?.decision === "allow_desktop_control_timed") {
          const grant = this.issue(call);
          outcome.issued = { kind: "timed", grant: grantView(grant) };
        } else if (outcome.answer?.decision === "allow_desktop_observe_session") {
          this.setObservation(call, true);
          outcome.issued = { kind: "observation" };
        }
        if (call.operation === "desktop_control") {
          this.activeDispatch = new Promise<void>(resolve => { releaseDispatch = resolve; });
        }
        outcome.forwarded = true;
      });
      check();
    } catch (error) {
      const reason = signal.aborted ? signal.reason : error;
      if (reason instanceof DesktopControlBlock) {
        outcome.block = reason.code;
        if (reason.detail) outcome.blockDetail = reason.detail;
        outcome.guardStage = reason.guardStage;
      }
      else if (signal.aborted) outcome.block = "cancelled";
      else outcome.failed = true;
    } finally {
      if (releaseDispatch) {
        this.activeDispatch = undefined;
        releaseDispatch();
      }
    }
    return outcome;
  }

  private issue(call: DesktopCall): TimedGrant {
    if (this.grant) this.dropGrant("revoked");
    const issuedAt = this.now();
    const grant = {
      id: randomUUID(), serverId: call.serverId, pairingId: call.pairingId,
      issuedAt, expiresAt: issuedAt + call.minutes * 60_000, minutes: call.minutes,
    };
    this.grant = grant;
    this.scheduleExpiry(grant);
    this.notify();
    return grant;
  }

  private scheduleExpiry(grant: TimedGrant): void {
    this.timer = setTimeout(() => {
      if (this.grant !== grant) return;
      this.expire();
      if (this.grant === grant) this.scheduleExpiry(grant);
    }, Math.max(1, grant.expiresAt - this.now()));
    this.timer.unref?.();
  }

  private expire(): void {
    if (this.grant && this.grant.expiresAt <= this.now()) this.dropGrant("expired");
  }

  private dropGrant(reason: DesktopControlBlockReason): void {
    const grant = this.grant;
    if (!grant) return;
    this.grant = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.cancel(call => sameScope(call, grant), reason);
    this.notify();
  }

  private invalidate(matches: (scope: DesktopScope) => boolean, reason: DesktopControlBlockReason): void {
    if (this.grant && matches(this.grant)) this.dropGrant(reason);
    const previousObservationCount = this.observations.size;
    for (const [key, scope] of this.observations) {
      if (matches(scope)) this.observations.delete(key);
    }
    if (this.observations.size !== previousObservationCount) this.notify();
    this.cancel(matches, reason);
  }

  private cancel(matches: (call: DesktopCall) => boolean, reason: DesktopControlBlockReason): void {
    for (const [request, controller] of this.requests) {
      if (matches(request)) controller.abort(new DesktopControlBlock(reason));
    }
  }

  private notify(): void {
    queueMicrotask(this.changed);
  }
}
