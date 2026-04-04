import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import type { SessionBindingRecord } from "../../infra/outbound/session-binding-service.js";
import type { MsgContext } from "../templating.js";
import type { GetReplyOptions, ReplyPayload } from "../types.js";
import type { ReplyDispatcher } from "./reply-dispatcher.js";
import { buildTestCtx } from "./test-ctx.js";

type AbortResult = { handled: boolean; aborted: boolean; stoppedSubagents?: number };

const routeReplyMocks = vi.hoisted(() => ({
  routeReply: vi.fn(async () => ({ ok: false, error: "routeReply mocked in ACP tests" })),
}));

const abortMocks = vi.hoisted(() => ({
  tryFastAbortFromMessage: vi.fn<() => Promise<AbortResult>>(async () => ({
    handled: false,
    aborted: false,
  })),
}));

const dispatchRuntimeMocks = vi.hoisted(() => ({
  createInternalHookEvent: vi.fn(),
  loadSessionStore: vi.fn(() => ({})),
  resolveSessionStoreEntry: vi.fn(() => ({ existing: undefined })),
  resolveStorePath: vi.fn(() => "/tmp/mock-sessions.json"),
  triggerInternalHook: vi.fn(async () => {}),
}));

const bindingRecordMocks = vi.hoisted(() => ({
  resolve: vi.fn<(params: Record<string, unknown>) => SessionBindingRecord | null>(() => null),
  touch: vi.fn(),
}));

const sessionBindingServiceMocks = vi.hoisted(() => ({
  listBySession: vi.fn<(targetSessionKey: string) => SessionBindingRecord[]>(() => []),
  resolveByConversation: vi.fn(() => null),
  touch: vi.fn(),
}));

const acpManagerMocks = vi.hoisted(() => ({
  manager: {
    resolveSession: vi.fn(() => ({ kind: "none" as const, sessionKey: undefined })),
    runTurn: vi.fn(async () => undefined),
    getObservabilitySnapshot: vi.fn(() => ({
      runtimeCache: { activeSessions: 0, idleTtlMs: 0, evictedTotal: 0 },
      turns: {
        active: 0,
        queueDepth: 0,
        completed: 0,
        failed: 0,
        averageLatencyMs: 0,
        maxLatencyMs: 0,
      },
      errorsByCode: {},
    })),
  },
  reset: vi.fn(),
}));

const sessionMetaMocks = vi.hoisted(() => ({
  readAcpSessionEntry: vi.fn(() => null),
}));

const hookRunnerMocks = vi.hoisted(() => ({
  hasHooks: vi.fn<(hookName?: string) => boolean>(() => false),
  runMessageReceived: vi.fn(async () => {}),
  runInboundClaimForPluginOutcome: vi.fn(async () => ({ status: "no_handler" as const })),
}));

const ttsMocks = vi.hoisted(() => ({
  maybeApplyTtsToPayload: vi.fn(async (params: { payload: ReplyPayload }) => params.payload),
  normalizeTtsAutoMode: vi.fn((value: unknown) =>
    typeof value === "string" ? value : undefined,
  ),
  resolveTtsConfig: vi.fn(() => ({ mode: "final" })),
}));

vi.mock("./route-reply.runtime.js", () => ({
  isRoutableChannel: (channel: string | undefined) =>
    Boolean(channel && ["telegram", "slack", "discord", "mattermost"].includes(channel)),
  routeReply: routeReplyMocks.routeReply,
}));

vi.mock("./route-reply.js", () => ({
  isRoutableChannel: (channel: string | undefined) =>
    Boolean(channel && ["telegram", "slack", "discord", "mattermost"].includes(channel)),
  routeReply: routeReplyMocks.routeReply,
}));

vi.mock("./abort.runtime.js", () => ({
  tryFastAbortFromMessage: abortMocks.tryFastAbortFromMessage,
  formatAbortReplyText: () => "aborted",
}));

vi.mock("./dispatch-from-config.runtime.js", () => ({
  createInternalHookEvent: dispatchRuntimeMocks.createInternalHookEvent,
  loadSessionStore: dispatchRuntimeMocks.loadSessionStore,
  resolveSessionStoreEntry: dispatchRuntimeMocks.resolveSessionStoreEntry,
  resolveStorePath: dispatchRuntimeMocks.resolveStorePath,
  triggerInternalHook: dispatchRuntimeMocks.triggerInternalHook,
}));

vi.mock("../../infra/diagnostic-events.js", () => ({
  isDiagnosticsEnabled: () => false,
}));

vi.mock("../../logging/diagnostic.js", () => ({
  logMessageQueued: vi.fn(),
  logMessageProcessed: vi.fn(),
  logSessionStateChange: vi.fn(),
}));

vi.mock("../../bindings/records.js", () => ({
  resolveConversationBindingRecord: (params: Record<string, unknown>) =>
    bindingRecordMocks.resolve(params),
  touchConversationBindingRecord: (bindingId: string) => bindingRecordMocks.touch(bindingId),
}));

vi.mock("../../infra/outbound/session-binding-service.js", () => ({
  getSessionBindingService: () => ({
    bind: vi.fn(async () => {
      throw new Error("bind not mocked");
    }),
    getCapabilities: vi.fn(() => ({
      adapterAvailable: true,
      bindSupported: true,
      unbindSupported: true,
      placements: ["current", "child"] as const,
    })),
    listBySession: (targetSessionKey: string) =>
      sessionBindingServiceMocks.listBySession(targetSessionKey),
    resolveByConversation: sessionBindingServiceMocks.resolveByConversation,
    touch: sessionBindingServiceMocks.touch,
    unbind: vi.fn(async () => []),
  }),
}));

vi.mock("../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => hookRunnerMocks,
  getGlobalPluginRegistry: () => ({ plugins: [] }),
}));

vi.mock("../../plugins/conversation-binding.js", () => ({
  buildPluginBindingDeclinedText: vi.fn(() => ""),
  buildPluginBindingErrorText: vi.fn(() => ""),
  buildPluginBindingUnavailableText: vi.fn(() => ""),
  hasShownPluginBindingFallbackNotice: vi.fn(() => false),
  isPluginOwnedSessionBindingRecord: vi.fn(() => false),
  markPluginBindingFallbackNoticeShown: vi.fn(),
  toPluginConversationBinding: vi.fn(() => null),
}));

vi.mock("../../acp/control-plane/manager.js", () => ({
  AcpSessionManager: class AcpSessionManager {},
  getAcpSessionManager: () => acpManagerMocks.manager,
  __testing: {
    resetAcpSessionManagerForTests: () => acpManagerMocks.reset(),
    setAcpSessionManagerForTests: vi.fn(),
  },
}));

vi.mock("../../acp/runtime/session-meta.js", () => ({
  readAcpSessionEntry: sessionMetaMocks.readAcpSessionEntry,
}));

vi.mock("../../config/sessions/delivery-info.js", () => ({
  parseSessionThreadInfo: vi.fn(() => ({ baseSessionKey: undefined, threadId: undefined })),
}));

vi.mock("../../media-understanding/apply.js", () => ({
  applyMediaUnderstanding: vi.fn(async () => {}),
}));

vi.mock("../../media-understanding/runner.js", () => ({
  buildProviderRegistry: vi.fn(() => new Map()),
  createMediaAttachmentCache: vi.fn(() => ({
    getBuffer: vi.fn(async () => ({ buffer: Buffer.from("") })),
  })),
  normalizeMediaAttachments: vi.fn(() => []),
  resolveMediaAttachmentLocalRoots: vi.fn(() => []),
  runCapability: vi.fn(async () => ({
    outputs: [],
    decision: {
      providerId: undefined,
      providerKind: "none",
      reason: "no_attachments",
      capability: "image",
      attachmentIndices: [],
    },
  })),
}));

vi.mock("../../channels/plugins/index.js", () => ({
  getChannelPlugin: vi.fn(() => undefined),
  normalizeChannelId: vi.fn((value: string | undefined) => value),
}));

vi.mock("../../infra/outbound/message-action-runner.js", () => ({
  runMessageAction: vi.fn(async () => undefined),
}));

vi.mock("../../infra/agent-events.js", () => ({
  emitAgentEvent: vi.fn(),
}));

vi.mock("../../globals.js", () => ({
  logVerbose: vi.fn(),
}));

vi.mock("../../tts/tts.js", () => ({
  maybeApplyTtsToPayload: (params: unknown) => ttsMocks.maybeApplyTtsToPayload(params),
  normalizeTtsAutoMode: (value: unknown) => ttsMocks.normalizeTtsAutoMode(value),
  resolveTtsConfig: (cfg: OpenClawConfig) => ttsMocks.resolveTtsConfig(cfg),
}));

vi.mock("../../tts/tts.runtime.js", () => ({
  maybeApplyTtsToPayload: (params: unknown) => ttsMocks.maybeApplyTtsToPayload(params),
}));

vi.mock("../../tts/tts-config.js", () => ({
  normalizeTtsAutoMode: (value: unknown) => ttsMocks.normalizeTtsAutoMode(value),
  resolveConfiguredTtsMode: (cfg: OpenClawConfig) => ttsMocks.resolveTtsConfig(cfg).mode,
}));

const emptyConfig = {} as OpenClawConfig;
let dispatchReplyFromConfig: typeof import("./dispatch-from-config.js").dispatchReplyFromConfig;
let resetInboundDedupe: typeof import("./inbound-dedupe.js").resetInboundDedupe;

function createDispatcher(): ReplyDispatcher {
  return {
    sendToolResult: vi.fn(() => true),
    sendBlockReply: vi.fn(() => true),
    sendFinalReply: vi.fn(() => true),
    waitForIdle: vi.fn(async () => {}),
    getQueuedCounts: vi.fn(() => ({ tool: 0, block: 0, final: 0 })),
    getFailedCounts: vi.fn(() => ({ tool: 0, block: 0, final: 0 })),
    markComplete: vi.fn(),
  };
}

function setNoAbort() {
  abortMocks.tryFastAbortFromMessage.mockResolvedValue({
    handled: false,
    aborted: false,
  });
}

describe("dispatchReplyFromConfig ACP bound-session dispatch", () => {
  beforeAll(async () => {
    ({ dispatchReplyFromConfig } = await import("./dispatch-from-config.js"));
    ({ resetInboundDedupe } = await import("./inbound-dedupe.js"));
  });

  beforeEach(() => {
    setNoAbort();
    resetInboundDedupe();
    routeReplyMocks.routeReply.mockReset();
    routeReplyMocks.routeReply.mockResolvedValue({
      ok: false,
      error: "routeReply mocked in ACP tests",
    });
    bindingRecordMocks.resolve.mockReset();
    bindingRecordMocks.resolve.mockReturnValue(null);
    bindingRecordMocks.touch.mockReset();
    sessionBindingServiceMocks.listBySession.mockReset();
    sessionBindingServiceMocks.listBySession.mockReturnValue([]);
    sessionBindingServiceMocks.resolveByConversation.mockReset();
    sessionBindingServiceMocks.resolveByConversation.mockReturnValue(null);
    sessionBindingServiceMocks.touch.mockReset();
    acpManagerMocks.manager.resolveSession.mockReset();
    acpManagerMocks.manager.resolveSession.mockReturnValue({
      kind: "none",
      sessionKey: undefined,
    });
    acpManagerMocks.manager.runTurn.mockReset();
    acpManagerMocks.manager.runTurn.mockResolvedValue(undefined);
    acpManagerMocks.manager.getObservabilitySnapshot.mockClear();
    sessionMetaMocks.readAcpSessionEntry.mockReset();
    sessionMetaMocks.readAcpSessionEntry.mockReturnValue(null);
    hookRunnerMocks.hasHooks.mockReset();
    hookRunnerMocks.hasHooks.mockReturnValue(false);
    hookRunnerMocks.runMessageReceived.mockReset();
    hookRunnerMocks.runInboundClaimForPluginOutcome.mockReset();
    hookRunnerMocks.runInboundClaimForPluginOutcome.mockResolvedValue({
      status: "no_handler",
    });
    dispatchRuntimeMocks.loadSessionStore.mockReset();
    dispatchRuntimeMocks.loadSessionStore.mockReturnValue({});
    dispatchRuntimeMocks.resolveSessionStoreEntry.mockReset();
    dispatchRuntimeMocks.resolveSessionStoreEntry.mockReturnValue({ existing: undefined });
  });

  it("dispatches ACP runtime when the effective session key is the bound ACP session key", async () => {
    const inboundSessionKey = "agent:main:webchat:channel:CHAN1";
    const boundAcpSessionKey = "agent:codex-acp:session-bound-1";
    bindingRecordMocks.resolve.mockReturnValue({
      bindingId: "binding-acp-dispatch-1",
      targetSessionKey: boundAcpSessionKey,
      targetKind: "session",
      conversation: {
        channel: "webchat",
        accountId: "default",
        conversationId: "channel:CHAN1",
      },
      status: "active",
      boundAt: 1710000000000,
      metadata: {},
    } satisfies SessionBindingRecord);
    acpManagerMocks.manager.resolveSession.mockReturnValue({
      kind: "ready",
      sessionKey: boundAcpSessionKey,
      meta: {
        backend: "acpx",
        agent: "codex",
        runtimeSessionName: "runtime:bound-1",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1710000000000,
      },
    });

    const cfg = {
      acp: {
        enabled: true,
        dispatch: { enabled: true },
      },
    } as OpenClawConfig;
    const dispatcher = createDispatcher();
    const ctx = buildTestCtx({
      Provider: "webchat",
      Surface: "webchat",
      SessionKey: inboundSessionKey,
      AccountId: "default",
      BodyForAgent: "hello from bound chat",
      OriginatingChannel: "mattermost",
      OriginatingTo: "channel:CHAN1",
      To: "channel:CHAN1",
      ExplicitDeliverRoute: true,
    });
    const replyResolver = vi.fn(async () => ({ text: "fallback" }) as ReplyPayload);

    await dispatchReplyFromConfig({ ctx, cfg, dispatcher, replyResolver });

    expect(bindingRecordMocks.touch).toHaveBeenCalledWith("binding-acp-dispatch-1");
    expect(replyResolver).not.toHaveBeenCalled();
    expect(routeReplyMocks.routeReply).not.toHaveBeenCalled();
    expect(acpManagerMocks.manager.runTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: boundAcpSessionKey,
      }),
    );
    expect(acpManagerMocks.manager.runTurn).toHaveBeenCalledTimes(1);
  });

  it("uses the normal reply path when no bound ACP session is resolved", async () => {
    const inboundSessionKey = "agent:main:webchat:channel:CHAN1";

    const cfg = {
      acp: {
        enabled: true,
        dispatch: { enabled: true },
      },
    } as OpenClawConfig;
    const dispatcher = createDispatcher();
    const ctx = buildTestCtx({
      Provider: "webchat",
      Surface: "webchat",
      SessionKey: inboundSessionKey,
      AccountId: "default",
      BodyForAgent: "hello without binding",
      OriginatingChannel: "mattermost",
      OriginatingTo: "channel:CHAN1",
      To: "channel:CHAN1",
      ExplicitDeliverRoute: true,
    });
    const replyResolver = vi.fn(
      async (
        _ctx: MsgContext,
        _opts?: GetReplyOptions,
        _cfg?: OpenClawConfig,
      ) => ({ text: "fallback" }) satisfies ReplyPayload,
    );

    await dispatchReplyFromConfig({ ctx, cfg, dispatcher, replyResolver });

    expect(replyResolver).toHaveBeenCalledTimes(1);
    expect(acpManagerMocks.manager.runTurn).not.toHaveBeenCalled();
  });

});
