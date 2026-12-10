import type {
  BusinessConnectionRepository,
  IngestRepository
} from "../ports/repositories.js";

const REPLAY_LEASE_SEC = 60;
const REPLAY_BATCH_SIZE = 25;

export class PendingReplayService {
  constructor(
    private readonly connectionRepo: BusinessConnectionRepository,
    private readonly ingestRepo: IngestRepository
  ) {}

  async replayForConnection(params: {
    telegramConnectionId: string;
    businessBotId: number;
  }): Promise<{ replayedCount: number; acquiredLease: boolean; lostLease: boolean }> {
    const connection = await this.connectionRepo.findByTelegramConnectionId(
      params.telegramConnectionId
    );

    if (!connection || !connection.ownerId) {
      return { replayedCount: 0, acquiredLease: false, lostLease: false };
    }

    const leaseToken = crypto.randomUUID();
    const acquired = await this.connectionRepo.acquireReplayLease(
      connection.id,
      leaseToken,
      REPLAY_LEASE_SEC
    );

    if (!acquired) {
      return { replayedCount: 0, acquiredLease: false, lostLease: false };
    }

    let totalReplayed = 0;
    try {
      while (true) {
        const batch = await this.ingestRepo.replayPendingBatchForConnection({
          connectionId: connection.id,
          telegramConnectionId: connection.telegramConnectionId,
          leaseToken,
          businessBotId: params.businessBotId,
          limit: REPLAY_BATCH_SIZE
        });

        totalReplayed += batch.replayedCount;

        if (batch.lostLease) {
          return {
            replayedCount: totalReplayed,
            acquiredLease: true,
            lostLease: true
          };
        }

        if (batch.replayedCount < REPLAY_BATCH_SIZE) {
          break;
        }
      }

      return {
        replayedCount: totalReplayed,
        acquiredLease: true,
        lostLease: false
      };
    } finally {
      await this.connectionRepo.releaseReplayLease(connection.id, leaseToken);
    }
  }
}
