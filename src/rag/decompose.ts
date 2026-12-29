import { generateText } from 'ai';
import { getClient } from './summarize.js';
import { summaryLog } from '../logger.js';

/**
 * 查询理解（统一入口）：问题 → { 意图, 子问题 }。
 * - 意图（hint，非硬路由）：detail 细节题 / relation 关系题 / global 全局题 / stats 统计题。
 *   global 提示检索优先摘要层，relation 为后续图查询支路预留，stats 提示走 getNovelInfo。
 * - 子问题：T4 大型书的多跳问题拆成 2-3 个可独立检索的子问题，分别检索后合并精排。
 *
 * 快模型一次调用，失败回退为 detail + 原始查询（理解是增强，不是依赖）。
 */

export type QueryIntent = 'detail' | 'relation' | 'global' | 'stats';

export interface QueryUnderstanding {
  intent: QueryIntent;
  /** 拆解后的子问题（自包含、可直接用于语义检索）；单元素数组 = 不拆 */
  subQueries: string[];
  /** 关键词（2-5 个，含实体名/专名）：词法检索通道（trigram/BM25 类）用 */
  keywords: string[];
}

export async function understandQuery(question: string, opts?: { decompose?: boolean }): Promise<QueryUnderstanding> {
  const decompose = opts?.decompose ?? true;
  const system = decompose
    ? `你是检索查询规划器。做三件事：
1. 判断问题意图：detail（情节/细节，答案在某段原文里）、relation（人物/势力间关系）、global（全局综合：主题、弧线、伏笔线、整体评价）、stats（章节数/字数等统计）。
2. ${'若意图为 detail/relation/global 且问题复杂（跨章节、多跳、需综合多处），拆解为 2-3 个可独立检索的子问题（每个自包含）；简单问题或 stats 只输出原问题。'}
3. 抽取 2-5 个关键词（专有名词、实体名、核心术语，原词不改写），供字面检索。
只输出 JSON 对象，格式：{"intent":"detail","subQueries":["子问题1"],"keywords":["关键词1"]}。不要任何其他内容。`
    : `判断用户关于一本书/文档的问题，输出三项：
- intent 四选一：detail（情节细节）/ relation（人物/势力关系）/ global（全局综合：主题、弧线、伏笔、整体评价）/ stats（章节数、字数等统计）
- subQueries：固定为 [原问题]
- keywords：问题里的 2-5 个关键词（专有名词、实体名、核心术语，原词不改写）
只输出 JSON 对象，格式：{"intent":"detail","subQueries":["原问题"],"keywords":["关键词1"]}。不要任何其他内容。`;

  try {
    const result = await generateText({
      model: getClient()(process.env.MODEL_FAST || 'glm-4-flash'),
      system,
      prompt: question,
      maxRetries: 2,
    });

    const match = result.text.match(/\{[\s\S]*\}/);
    if (match) {
      const obj = JSON.parse(match[0]) as { intent?: string; subQueries?: unknown; keywords?: unknown };
      const INTENTS: QueryIntent[] = ['detail', 'relation', 'global', 'stats'];
      const intent = INTENTS.includes(obj.intent as QueryIntent) ? (obj.intent as QueryIntent) : 'detail';
      let subQueries: string[] = [question];
      if (decompose && Array.isArray(obj.subQueries)) {
        const sub = obj.subQueries.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 3);
        if (sub.length > 0) subQueries = sub;
      }
      const keywords = Array.isArray(obj.keywords)
        ? obj.keywords.filter((s): s is string => typeof s === 'string' && s.trim().length >= 2).slice(0, 5)
        : [];
      return { intent, subQueries, keywords };
    }
  } catch (err) {
    summaryLog.warn({ err: err instanceof Error ? err.message : String(err) }, '查询理解失败，回退默认');
  }

  return { intent: 'detail', subQueries: [question], keywords: [] };
}
