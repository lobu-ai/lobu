#!/usr/bin/env bun

import { createLogger } from "@lobu/core";
import type { ConversationStateStore } from "../connections/conversation-state-store.js";
import {
  computeSessionKey,
  type ISessionManager,
  type SessionStore,
  type ThreadSession,
} from "../session.js";

const logger = createLogger("session-manager");

/**
 * Session storage backed by the shared conversation state layer.
 * Thread sessions and chat history share the same StateAdapter-backed
 * storage abstraction.
 */
export class StateAdapterSessionStore implements SessionStore {
  constructor(private readonly conversations: ConversationStateStore) {}

  async get(sessionKey: string): Promise<ThreadSession | null> {
    try {
      return await this.conversations.getSession(sessionKey);
    } catch (error) {
      logger.error(`Failed to get session ${sessionKey}:`, error);
      return null;
    }
  }

  async set(sessionKey: string, session: ThreadSession): Promise<void> {
    await this.conversations.setSession(sessionKey, session);
    logger.debug(`Stored session ${sessionKey}`);
  }

  async delete(sessionKey: string): Promise<void> {
    await this.conversations.deleteSession(sessionKey);
    logger.debug(`Deleted session ${sessionKey}`);
  }
}

/**
 * Session manager that abstracts session storage
 */
export class SessionManager implements ISessionManager {
  private store: SessionStore;

  constructor(store: SessionStore) {
    this.store = store;
  }

  /**
   * Get session by session key
   */
  async getSession(sessionKey: string): Promise<ThreadSession | null> {
    return await this.store.get(sessionKey);
  }

  /**
   * Create or update a session
   */
  async setSession(session: ThreadSession): Promise<void> {
    const sessionKey = computeSessionKey(session);
    await this.store.set(sessionKey, session);
  }

  /**
   * Delete a session
   */
  async deleteSession(sessionKey: string): Promise<void> {
    await this.store.delete(sessionKey);
  }

  /**
   * Update session activity timestamp
   */
  async touchSession(sessionKey: string): Promise<void> {
    const session = await this.getSession(sessionKey);
    if (session) {
      session.lastActivity = Date.now();
      await this.setSession(session);
    }
  }
}
