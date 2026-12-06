export type HandoffRole = 'planner' | 'builder' | 'none'

/** What this session is in the handoff, and what it has already picked up. */
export type HandoffSession = {
  role: HandoffRole
  /** The last plan revision this Builder started working on. */
  seenRev: number
  /** The last report id this Planner was told about. */
  seenReport: number
}

declare module 'claude-code' {
  interface PluginState {
    handoff: { session: Shaped<HandoffSession> }
  }
}
