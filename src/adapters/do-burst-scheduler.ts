import type {
  BurstCancelEvent,
  BurstDispatchEvent,
  BurstDispatchResult,
  BurstRecoveryEvent,
  BurstScheduler
} from "../ports/burst-scheduler.js";

export function buildBurstDurableObjectName(
  ownerId: string,
  businessConnectionId: string,
  contactId: string
): string {
  return `burst:${ownerId}:${businessConnectionId}:${contactId}`;
}

export class DurableObjectBurstScheduler implements BurstScheduler {
  constructor(private readonly namespace: DurableObjectNamespace) {}

  async enqueueContactMessage(
    event: BurstDispatchEvent
  ): Promise<BurstDispatchResult> {
    return this.postToDo(
      event.ownerId,
      event.businessConnectionId,
      event.contactId,
      "/enqueue",
      event
    );
  }

  async cancelForOwnerReply(
    event: BurstCancelEvent
  ): Promise<BurstDispatchResult> {
    return this.postToDo(
      event.ownerId,
      event.businessConnectionId,
      event.contactId,
      "/cancel",
      event
    );
  }

  async recoverOverdueBurst(
    event: BurstRecoveryEvent
  ): Promise<BurstDispatchResult> {
    return this.postToDo(
      event.ownerId,
      event.businessConnectionId,
      event.contactId,
      "/recover",
      event
    );
  }

  private async postToDo(
    ownerId: string,
    businessConnectionId: string,
    contactId: string,
    path: string,
    payload: unknown
  ): Promise<BurstDispatchResult> {
    const name = buildBurstDurableObjectName(
      ownerId,
      businessConnectionId,
      contactId
    );
    const id = this.namespace.idFromName(name);
    const stub = this.namespace.get(id);

    const response = await stub.fetch(`https://chat-burst-do${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      throw new Error(
        `ChatBurstDO ${path} failed with status ${response.status}`
      );
    }

    return (await response.json()) as BurstDispatchResult;
  }
}
