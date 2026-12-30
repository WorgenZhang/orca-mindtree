import type {
  BotChatInfo,
  BotInfo,
  ExtractParentOptionsResult,
  MindTree,
  MindTreeSettings,
  SplitCandidate,
  UserPrefs
} from './core/types.ts'

export interface DispatchNodeResult {
  nodeId: string
  ok: boolean
  chatId?: string
  chatTitle?: string
  botName: string
  isFollowUp?: boolean
  healed?: boolean
  dispatchCount?: number
  unlockedAncestorIds?: string[]
  // Sent, but cancelled or outdated before the node was written.
  cancelled?: string
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'mindtree.loadState': {
      output: {
        trees: MindTree[]
        prefs: UserPrefs
        settings: MindTreeSettings
      }
    }
    'mindtree.saveState': {
      input: {
        removedTree?: Pick<MindTree, 'id' | 'rootId' | 'createdAt'>
        // As loaded, with stamps, then edited. Omitting a tree does not delete it.
        trees: MindTree[]
        base?: string
        prefs: UserPrefs
      }
      // The state as stored, stamps included. Go on from this.
      output: { ok: true; trees: MindTree[]; prefs: UserPrefs; base?: string }
    }
    // Changes from the sidebar. They are applied to the stored trees, never replace them.
    'mindtree.editTrees': {
      input: {
        create?: MindTree[]
        // Reference sources of the created tree, stored in the same step.
        sources?: unknown[]
        // `from` is the name the user saw.
        rename?: { treeId: string; title: string; from?: string }
        // `base` of the state this was decided on.
        base?: string
        remove?: Pick<MindTree, 'id' | 'rootId' | 'createdAt'>
        prefs?: Partial<UserPrefs>
      }
      output: { ok: true; base?: string }
    }
    'mindtree.listBots': {
      output: { bots: BotInfo[] }
    }
    'mindtree.listChats': {
      input: { botName: string; includeClosed?: boolean }
      output: { botName: string; chats: BotChatInfo[] }
    }
    'mindtree.openChat': {
      input: {
        botName: string
        chatId: string
        focus?: boolean
        treeId?: string
        nodeId?: string
      }
      output: { ok: true; chatId?: string; healed?: boolean }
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
    // Same picker as the main view. Reads metadata or counts, never sends.
    'mindtree.draftSources': {
      input: { action: 'draft' | 'open'; sources?: unknown[]; inspect?: boolean; botId?: string; chatId?: string }
      output: Record<string, unknown>
    }
    'mindtree.attachSources': {
      input: { tree: MindTree; sources: unknown[] }
      output: { ok: true }
    }
    'mindtree.dispatchNodes': {
      input: {
        treeId: string
        nodeIds: string[]
        targetBotName: string
        referenceNodeIds?: string[]
        followUpInstruction?: string
      }
      output: {
        tree: MindTree
        results: DispatchNodeResult[]
      }
    }
    'mindtree.refreshChatting': {
      input: { treeId?: string }
      output: {
        tree?: MindTree
        trees?: MindTree[]
        changedNodeIds: string[]
        waitingNodeIds?: string[]
        queuedNodeIds?: string[]
        timedOutNodeIds?: string[]
        chattingNodeIds?: string[]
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
    }
    'mindtree.mainViewStatus': {
      running: boolean
      connectedClients: number
    }
  }
}
