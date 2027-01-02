import type {
  BotChatInfo,
  BotInfo,
  DispatchTarget,
  ExtractParentOptionsResult,
  MindTree,
  MindTreeSettings,
  ProjectSessionPage,
  ProjectSessionRef,
  SessionKind,
  SplitCandidate,
  UserPrefs,
  WriteConflictInfo
} from './core/types.ts'

export interface DispatchNodeResult {
  nodeId: string
  ok: boolean
  chatId?: string
  chatTitle?: string
  botName: string
  sessionKind?: SessionKind
  projectSession?: ProjectSessionRef
  targetLabel?: string
  isFollowUp?: boolean
  healed?: boolean
  disconnected?: boolean
  dispatchCount?: number
  unlockedAncestorIds?: string[]
  error?: string
}

export type OpenChatMode =
  | 'bot_chat'
  | 'terminal'
  | 'workspace_only'
  | 'manual_guide'
  | 'unconfirmed'

export interface SaveStateConflictResponse {
  ok: false
  code: 'WRITE_CONFLICT'
  error: string
  conflict: WriteConflictInfo
  state: {
    revision: number
    trees: MindTree[]
    prefs: UserPrefs
    settings: MindTreeSettings
  }
}

export type SaveStateRpcOutput =
  | { ok: true; revision: number }
  | SaveStateConflictResponse

declare module 'orca' {
  interface PluginRequests {
    'mindtree.loadState': {
      output: {
        revision: number
        trees: MindTree[]
        prefs: UserPrefs
        settings: MindTreeSettings
      }
    }
    'mindtree.saveState': {
      input: {
        trees: MindTree[]
        prefs: UserPrefs
        expectedRevision?: number
        force?: boolean
      }
      output: SaveStateRpcOutput
    }
    'mindtree.listBots': {
      output: { bots: BotInfo[] }
    }
    'mindtree.listProjectSessions': {
      input: { scope?: string } | undefined
      output: ProjectSessionPage
    }
    'mindtree.listChats': {
      input: { botName: string; includeClosed?: boolean }
      output: { botName: string; chats: BotChatInfo[] }
    }
    'mindtree.openChat': {
      input: {
        botName?: string
        chatId: string
        sessionKind?: SessionKind
        focus?: boolean
        treeId?: string
        nodeId?: string
      }
      output: {
        ok: true
        chatId?: string
        healed?: boolean
        mode?: OpenChatMode
        title?: string
        workspaceName?: string
        message?: string
      }
    }
    'mindtree.rebindNodeSession': {
      input: {
        treeId: string
        nodeId: string
        sessionId: string
        projectSession: ProjectSessionRef
        chatTitle?: string
        lastSaid?: string
        lastActivityAt?: number
      }
      output: {
        tree: MindTree
      }
    }
    'mindtree.closeChat': {
      input: { botName: string; chatId: string; treeId?: string; nodeId?: string }
      output: {
        closed: boolean
        alreadyClosed?: boolean
        refused?: boolean
        reason?: string
        chatId?: string
      }
    }
    'mindtree.splitBranches': {
      input: {
        treeId: string
        sourceText?: string
      }
      output: {
        candidates: SplitCandidate[]
        source: 'ai' | 'heuristic'
        contextPreview: string
      }
    }
    'mindtree.extractParentOptions': {
      input: {
        treeId: string
        parentId: string
        customText?: string
        mode?: 'auto' | 'heuristic'
      }
      output: ExtractParentOptionsResult
    }
    'mindtree.dispatchNodes': {
      input: {
        treeId: string
        nodeIds: string[]
        targetBotName?: string
        target?: DispatchTarget
        referenceNodeIds?: string[]
        followUpInstruction?: string
      }
      output: {
        tree: MindTree
        results: DispatchNodeResult[]
      }
    }
    'mindtree.refreshChatting': {
      input: { treeId?: string; includeRemoteRootTreeId?: string }
      output: {
        tree?: MindTree
        trees?: MindTree[]
        changedNodeIds: string[]
        waitingNodeIds?: string[]
        queuedNodeIds?: string[]
        timedOutNodeIds?: string[]
        chattingNodeIds?: string[]
        unavailableDevices?: string[]
        unavailableEnvironmentIds?: string[]
        autoClosedNodeIds?: string[]
      }
    }
    'mindtree.distillConclusion': {
      input: {
        treeId: string
        nodeId: string
      }
      output: {
        conclusion: string
        source: 'ai' | 'heuristic'
        lastSaid: string
      }
    }
    'mindtree.mergeToMain': {
      input: {
        treeId: string
        nodeIds: string[]
        summaryText: string
      }
      output: {
        tree: MindTree
        chatId?: string
        botName: string
        sessionKind?: SessionKind
        targetLabel?: string
      }
    }
    'mindtree.openMainView': {
      input: {
        treeId?: string
        theme?: 'light' | 'dark'
      }
      output: {
        ok: true
        url: string
        reused: boolean
        browserPageId?: string
        fallbackWorkspaceName?: string
        fallbackWorkspaceActivated?: boolean
      }
    }
    'mindtree.getMainViewStatus': {
      output: {
        running: boolean
        connectedClients: number
        url?: string
      }
    }
  }

  interface PluginPanelEvents {
    'mindtree.stateChanged': {
      activeTreeId?: string
      updatedAt: number
      revision?: number
    }
    'mindtree.mainViewStatus': {
      running: boolean
      connectedClients: number
    }
  }
}
