import { EventEmitter } from 'node:events';
import type { ChatTurnEvent } from '../../shared/types.js';

export type StudioEvent =
  | { type: 'project.updated'; projectId: string }
  | { type: 'stage.log'; projectId: string; stageId: string; chunk: string }
  | { type: 'agent.updated'; agentId: string }
  | { type: 'computer.updated'; computerId?: string }
  | { type: 'item.updated'; itemId: string }
  | {
      type: 'turn.event';
      turnId: string;
      agentId?: string;
      conversationId?: string | null;
      event: ChatTurnEvent;
    }
  | { type: 'activity.created' };

class StudioEventBus extends EventEmitter {
  publish(event: StudioEvent): void {
    this.emit('studio', event);
    if (event.type === 'turn.event') {
      this.emit(`turn:${event.turnId}`, event.event);
      if (event.agentId) {
        const convKey = event.conversationId
          ? `conv:${event.agentId}:${event.conversationId}`
          : `conv:${event.agentId}`;
        this.emit(convKey, event.event);
        this.emit(`conv:${event.agentId}:*`, event.event);
      }
    }
  }

  waitForTurnEvent(turnId: string, timeoutMs: number): Promise<ChatTurnEvent | null> {
    return new Promise((resolve) => {
      const key = `turn:${turnId}`;
      const timer = setTimeout(() => {
        this.off(key, onEvent);
        resolve(null);
      }, timeoutMs);

      const onEvent = (ev: ChatTurnEvent) => {
        clearTimeout(timer);
        this.off(key, onEvent);
        resolve(ev);
      };

      this.on(key, onEvent);
    });
  }

  waitForConversationEvent(
    agentId: string,
    conversationId: string | null,
    timeoutMs: number
  ): Promise<ChatTurnEvent | null> {
    return new Promise((resolve) => {
      const key = conversationId ? `conv:${agentId}:${conversationId}` : `conv:${agentId}:*`;
      const timer = setTimeout(() => {
        this.off(key, onEvent);
        resolve(null);
      }, timeoutMs);

      const onEvent = (ev: ChatTurnEvent) => {
        clearTimeout(timer);
        this.off(key, onEvent);
        resolve(ev);
      };

      this.on(key, onEvent);
    });
  }
}

export const eventBus = new StudioEventBus();
eventBus.setMaxListeners(100);
