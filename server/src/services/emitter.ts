// Abstraction over Socket.IO so services can be tested without a network.
export interface Emitter {
  toShow(showId: string, event: string, payload: unknown): void;
  toUser(userId: string, event: string, payload: unknown): void;
}

export const showRoom = (showId: string) => `show:${showId}`;
export const userRoom = (userId: string) => `user:${userId}`;

export class MemoryEmitter implements Emitter {
  events: { room: string; event: string; payload: any }[] = [];
  toShow(showId: string, event: string, payload: unknown) {
    this.events.push({ room: showRoom(showId), event, payload });
  }
  toUser(userId: string, event: string, payload: unknown) {
    this.events.push({ room: userRoom(userId), event, payload });
  }
  of(event: string) {
    return this.events.filter((e) => e.event === event);
  }
  clear() {
    this.events = [];
  }
}
