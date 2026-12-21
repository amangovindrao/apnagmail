import { EventEmitter } from 'node:events';

const emitter = new EventEmitter();
emitter.setMaxListeners(0);

export interface RealtimeEvent {
  type: string;
  [key: string]: any;
}

export function emitUser(userId: number, event: RealtimeEvent) {
  emitter.emit(`user:${userId}`, event);
}

export function onUser(userId: number, listener: (event: RealtimeEvent) => void): () => void {
  emitter.on(`user:${userId}`, listener);
  return () => emitter.off(`user:${userId}`, listener);
}
