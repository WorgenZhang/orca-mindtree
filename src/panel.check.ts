import type { JsonValue } from 'orca/host'
import { defineCheck } from 'orca/testing'
import { buildDemoTrees } from './core/sample.ts'

const demoTrees = buildDemoTrees(1_798_372_800_000)

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue
}

export default defineCheck({
  mindmapDefault: {
    storage: {
      'mindtree.state.v1': toJsonValue({
        version: 1,
        trees: demoTrees,
        prefs: {
          viewMode: 'mindmap',
          closeChildChatOnDecide: false,
          activeTreeId: demoTrees[0].id
        }
      })
    }
  },
  compactOutline: {
    storage: {
      'mindtree.state.v1': toJsonValue({
        version: 1,
        trees: demoTrees,
        prefs: {
          viewMode: 'outline',
          closeChildChatOnDecide: true,
          activeTreeId: demoTrees[0].id
        }
      })
    }
  },
  historySearch: {
    storage: {
      'mindtree.state.v1': toJsonValue({
        version: 1,
        trees: demoTrees,
        prefs: {
          viewMode: 'mindmap',
          closeChildChatOnDecide: false,
          activeTreeId: demoTrees[1].id
        }
      })
    }
  }
})
