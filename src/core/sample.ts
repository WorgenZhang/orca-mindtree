import { addChildNode, createTree, decideNode, markNodeDispatched, rejectNode, updateNode } from './tree.ts'
import type { MindTree } from './types.ts'

/**
 * Builds a realistic sample decision tree showcasing all 3 branch roles (`explore`, `decision`,
 * `implement`), all 5 statuses, parallel `decision` comparison sub-branches, bound Bot chats,
 * and a previous merge record.
 */
export function buildDemoTrees(baseNow = Date.now()): MindTree[] {
  let tree1 = createTree({
    id: 'demo_arch_tree',
    title: '新消息中心实时推送架构改造',
    rootBotName: '架构助手',
    rootChatId: 'demo-root-chat-001',
    rootChatTitle: '新消息中心实时推送方案探讨',
    rootLastSaid:
      '整体看有三大关键议题：1）推送通道选 WebSocket 还是 SSE；2）离线消息存储用 Redis Stream 还是 MySQL 队列；3）移动端断线重连补偿机制怎么设计。',
    rootLastActivityAt: baseNow - 6 * 60_000,
    now: baseNow - 40 * 60_000
  })

  // Branch 1: Decision with two parallel `decision` sub-branches (one decided, one rejected)
  const b1 = addChildNode(tree1, tree1.rootId, {
    id: 'demo_n_channel',
    role: 'decision',
    title: '推送通道协议选型',
    prompt: '对比 WebSocket、SSE 与长轮询在断线重连、网关成本与双向心跳上的取舍。',
    botName: '架构助手',
    now: baseNow - 35 * 60_000
  })
  tree1 = b1.tree

  const optA = addChildNode(tree1, b1.node.id, {
    id: 'demo_n_opt_sse',
    role: 'decision',
    title: '方向 A：SSE 单向流 + HTTP 上行',
    botName: '架构助手',
    now: baseNow - 32 * 60_000
  })
  tree1 = optA.tree
  tree1 = updateNode(
    tree1,
    optA.node.id,
    {
      chatId: 'demo-sub-chat-sse',
      chatTitle: '[脉络·定方案] 方向 A：SSE 单向流 + HTTP 上行',
      lastSaid: 'SSE 天然走标准 HTTP/2 多路复用，Nginx 零特殊配置，自带 Last-Event-ID 断线续传，非常契合通知推送。',
      lastActivityAt: baseNow - 22 * 60_000
    },
    baseNow - 22 * 60_000
  )
  tree1 = decideNode(
    tree1,
    optA.node.id,
    '采用 SSE + HTTP/2，接入成本低且断线续传可靠。',
    baseNow - 19 * 60_000
  )

  const optB = addChildNode(tree1, b1.node.id, {
    id: 'demo_n_opt_ws',
    role: 'decision',
    title: '方向 B：全双工 WebSocket 集群',
    botName: '架构助手',
    now: baseNow - 31 * 60_000
  })
  tree1 = optB.tree
  tree1 = updateNode(
    tree1,
    optB.node.id,
    {
      chatId: 'demo-sub-chat-ws',
      chatTitle: '[脉络·定方案] 方向 B：全双工 WebSocket 集群'
    },
    baseNow - 21 * 60_000
  )
  tree1 = rejectNode(
    tree1,
    optB.node.id,
    '需要额外维护有状态网关与心跳保活，现阶段通知无高频双向交互，过重。',
    baseNow - 19 * 60_000
  )
  tree1 = decideNode(
    tree1,
    b1.node.id,
    '主通道采用 SSE + 轻量 HTTP 上行，省去长连接负载均衡改造成本，断线原生支持 Last-Event-ID 续传。',
    baseNow - 18 * 60_000
  )

  // Branch 2: Waiting for decision (has fresh reply from Bot)
  const b2 = addChildNode(tree1, tree1.rootId, {
    id: 'demo_n_storage',
    role: 'decision',
    title: '离线消息持久化存储',
    prompt: '对比 Redis Stream、MySQL 分表与 Kafka 在 7 天回溯与成本上的表现。',
    botName: '架构助手',
    now: baseNow - 28 * 60_000
  })
  tree1 = b2.tree
  tree1 = updateNode(
    tree1,
    b2.node.id,
    {
      status: 'waiting',
      chatId: 'demo-sub-chat-storage',
      chatTitle: '[脉络·定方案] 离线消息持久化存储',
      lastSaid:
        '结论：建议采用「Redis Stream 热缓冲（24 小时）+ MySQL 异步落盘（30 天归档）」。纯 Redis 内存成本过高，纯 MySQL 高峰写入抖动明显，双写异步落盘最稳妥。',
      lastActivityAt: baseNow - 4 * 60_000
    },
    baseNow - 4 * 60_000
  )

  // Branch 3: Explore — Chatting (dispatched to another Bot)
  const b3 = addChildNode(tree1, tree1.rootId, {
    id: 'demo_n_reconnect',
    role: 'explore',
    title: '移动端弱网断线补偿机制',
    prompt: '搞清楚 Last-Event-ID 过期后客户端全量/增量拉取的边界逻辑。',
    botName: '前端助手',
    now: baseNow - 14 * 60_000
  })
  tree1 = b3.tree
  tree1 = markNodeDispatched(tree1, b3.node.id, {
    botName: '前端助手',
    chatId: 'demo-sub-chat-reconnect',
    chatTitle: '[脉络·问明白] 移动端弱网断线补偿机制',
    dispatchedAt: baseNow - 3 * 60_000
  })

  // Branch 4: Implement — Todo (ready to implement after channel decision)
  const b4 = addChildNode(tree1, tree1.rootId, {
    id: 'demo_n_gray',
    role: 'implement',
    title: '实现 SSE 推流与灰度降级开关',
    prompt: '按已锁定的 SSE + HTTP/2 方案实现服务端推流接口与按用户尾号灰度降级开关，并补充自动化验证。',
    botName: '架构助手',
    now: baseNow - 2 * 60_000
  })
  tree1 = b4.tree

  tree1 = {
    ...tree1,
    merges: [
      {
        mergedAt: baseNow - 15 * 60_000,
        summary: '阶段性确认：推送通道采用 SSE + HTTP/2，否决自建 WebSocket 集群。',
        nodeIds: [b1.node.id, optA.node.id],
        chatId: 'demo-root-chat-001',
        botName: '架构助手'
      }
    ],
    updatedAt: baseNow - 2 * 60_000
  }

  // Older history tree for search & chronological ordering showcase
  let tree2 = createTree({
    id: 'demo_perf_tree',
    title: 'MacBook 内存占用治理与开发工具精简',
    rootBotName: '效率助手',
    rootChatId: 'demo-root-chat-002',
    rootChatTitle: 'Mac 内存常驻进程排查',
    now: baseNow - 3 * 3600_000
  })
  const p1 = addChildNode(tree2, tree2.rootId, {
    id: 'demo_p_docker',
    role: 'decision',
    title: '容器运行时切换 OrbStack',
    botName: '效率助手',
    now: baseNow - 2.5 * 3600_000
  })
  tree2 = decideNode(
    p1.tree,
    p1.node.id,
    '从 Docker Desktop 迁移至 OrbStack，空闲内存从 4.2GB 降至 600MB。',
    baseNow - 2 * 3600_000
  )

  return [tree1, tree2]
}
