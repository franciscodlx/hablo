import { type Mission } from '../domain/mission.js';
import { type LiveFeed, missionView } from './live.js';
import { type MissionRepository } from './ports.js';

/**
 * A mission repository that announces every change on the live feed (ADR 0014). A decorator: the
 * use cases keep saving missions as before, and the live view sees each new state.
 */
export class LiveMissionRepository implements MissionRepository {
  constructor(
    private readonly inner: MissionRepository,
    private readonly feed: LiveFeed,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async save(mission: Mission): Promise<void> {
    await this.inner.save(mission);
    this.feed.publish({
      type: 'mission',
      conversationId: mission.callSid,
      mission: missionView(mission),
      at: this.now().toISOString(),
    });
  }

  findById(id: string): Promise<Mission | null> {
    return this.inner.findById(id);
  }

  findByCallSid(callSid: string): Promise<Mission | null> {
    return this.inner.findByCallSid(callSid);
  }

  recent(limit: number): Promise<readonly Mission[]> {
    return this.inner.recent(limit);
  }

  dialsSince(requesterPhone: string | null, since: Date): Promise<number> {
    return this.inner.dialsSince(requesterPhone, since);
  }

  dueBefore(now: Date): Promise<readonly Mission[]> {
    return this.inner.dueBefore(now);
  }

  pendingFor(requesterPhone: string): Promise<readonly Mission[]> {
    return this.inner.pendingFor(requesterPhone);
  }
}
