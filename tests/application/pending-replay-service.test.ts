import { describe, expect, it, vi } from "vitest";
import { PendingReplayService } from "../../src/application/pending-replay-service.js";
import type {
  BusinessConnectionRepository,
  IngestRepository
} from "../../src/ports/repositories.js";

describe("PendingReplayService", () => {
  it("acquires lease, replays batches, and releases lease conditionally", async () => {
    const connectionRepo: BusinessConnectionRepository = {
      findByTelegramConnectionId: vi.fn(async () => ({
        id: "conn-1",
        ownerId: "owner-1",
        telegramUserId: 555,
        telegramConnectionId: "tg-conn-1",
        userChatId: 555,
        status: "ACTIVE" as const,
        isEnabled: true,
        assistantEnabled: true,
        label: null,
        rightsJson: {
          canReply: true,
          canReadMessages: true,
          canDeleteSentMessages: false,
          canDeleteAllMessages: false
        },
        lastConnectionUpdateId: 100
      })),
      acquireReplayLease: vi.fn(async () => true),
      releaseReplayLease: vi.fn(async () => undefined),
      listByOwnerId: vi.fn(async () => []),
      setAssistantEnabledAtomically: vi.fn(async () => ({
        deduplicated: false,
        updated: true,
        notificationId: null
      })),
      reactivatePendingConnectionAtomically: vi.fn(async () => ({
        deduplicated: false,
        reactivated: true,
        notificationId: null
      })),
      rejectPendingReactivationAtomically: vi.fn(async () => ({
        deduplicated: false,
        removed: true,
        notificationId: null
      }))
    };

    const ingestRepo = {
      replayPendingBatchForConnection: vi.fn(async () => ({
        replayedCount: 4,
        lostLease: false
      }))
    } as unknown as IngestRepository;

    const service = new PendingReplayService(connectionRepo, ingestRepo);
    const res = await service.replayForConnection({
      telegramConnectionId: "tg-conn-1",
      businessBotId: 1002
    });

    expect(res).toEqual({
      replayedCount: 4,
      acquiredLease: true,
      lostLease: false
    });
    expect(connectionRepo.releaseReplayLease).toHaveBeenCalledTimes(1);
  });

  it("aborts immediately when replay lease is lost mid-batch", async () => {
    const connectionRepo: BusinessConnectionRepository = {
      findByTelegramConnectionId: vi.fn(async () => ({
        id: "conn-1",
        ownerId: "owner-1",
        telegramUserId: 555,
        telegramConnectionId: "tg-conn-1",
        userChatId: 555,
        status: "ACTIVE" as const,
        isEnabled: true,
        assistantEnabled: true,
        label: null,
        rightsJson: {
          canReply: true,
          canReadMessages: true,
          canDeleteSentMessages: false,
          canDeleteAllMessages: false
        },
        lastConnectionUpdateId: 100
      })),
      acquireReplayLease: vi.fn(async () => true),
      releaseReplayLease: vi.fn(async () => undefined),
      listByOwnerId: vi.fn(async () => []),
      setAssistantEnabledAtomically: vi.fn(async () => ({
        deduplicated: false,
        updated: true,
        notificationId: null
      })),
      reactivatePendingConnectionAtomically: vi.fn(async () => ({
        deduplicated: false,
        reactivated: true,
        notificationId: null
      })),
      rejectPendingReactivationAtomically: vi.fn(async () => ({
        deduplicated: false,
        removed: true,
        notificationId: null
      }))
    };

    const ingestRepo = {
      replayPendingBatchForConnection: vi.fn(async () => ({
        replayedCount: 2,
        lostLease: true
      }))
    } as unknown as IngestRepository;

    const service = new PendingReplayService(connectionRepo, ingestRepo);
    const res = await service.replayForConnection({
      telegramConnectionId: "tg-conn-1",
      businessBotId: 1002
    });

    expect(res).toEqual({
      replayedCount: 2,
      acquiredLease: true,
      lostLease: true
    });
    expect(connectionRepo.releaseReplayLease).toHaveBeenCalledTimes(1);
  });

  it("skips replay when connection is unlinked or lease is held by another worker", async () => {
    const connectionRepo: BusinessConnectionRepository = {
      findByTelegramConnectionId: vi.fn(async () => ({
        id: "conn-1",
        ownerId: "owner-1",
        telegramUserId: 555,
        telegramConnectionId: "tg-conn-1",
        userChatId: 555,
        status: "ACTIVE" as const,
        isEnabled: true,
        assistantEnabled: true,
        label: null,
        rightsJson: {
          canReply: true,
          canReadMessages: true,
          canDeleteSentMessages: false,
          canDeleteAllMessages: false
        },
        lastConnectionUpdateId: 100
      })),
      acquireReplayLease: vi.fn(async () => false),
      releaseReplayLease: vi.fn(async () => undefined),
      listByOwnerId: vi.fn(async () => []),
      setAssistantEnabledAtomically: vi.fn(async () => ({
        deduplicated: false,
        updated: true,
        notificationId: null
      })),
      reactivatePendingConnectionAtomically: vi.fn(async () => ({
        deduplicated: false,
        reactivated: true,
        notificationId: null
      })),
      rejectPendingReactivationAtomically: vi.fn(async () => ({
        deduplicated: false,
        removed: true,
        notificationId: null
      }))
    };

    const ingestRepo = {
      replayPendingBatchForConnection: vi.fn()
    } as unknown as IngestRepository;

    const service = new PendingReplayService(connectionRepo, ingestRepo);
    const res = await service.replayForConnection({
      telegramConnectionId: "tg-conn-1",
      businessBotId: 1002
    });

    expect(res).toEqual({
      replayedCount: 0,
      acquiredLease: false,
      lostLease: false
    });
    expect(ingestRepo.replayPendingBatchForConnection).not.toHaveBeenCalled();
  });
});
