import { embed } from './embed.js';
import { rerank } from './rerank.js';
import { searchNovelChunks, searchNovelChunksByKeywords } from './store.js';
import { ragScope } from './context.js';
import { understandQuery, type QueryIntent, type QueryUnderstanding } from './decompose.js';
import { retrieveLog } from '../logger.js';

/**
 * 统一检索入口：混合召回（稠密向量 + 词法 trigram）→ rerank 精排。
 * 所有调用方（Agent 工具 / 评测脚本）都走这里，保证评测测的就是线上真实链路。
 *
 * 降级策略：rerank API 挂了/限流时自动退回向量序——检索可用性优先于排序质量。
 * 混合召回：bge-m3 对专名（"背嵬军""掼首"）的字面召回不稳定，trigram 词法路补位；
 * 关键词来自 understandQuery（无额外 LLM 调用），无关键词则退化为纯向量路。
 * 意图 hint：global 问题时合并摘要层候选——是增强不是门禁。
 */

/** 粗召回条数：给 rerank 留足候选（召回少了精排无米下锅）。
 * 20 = 评测观察：部分难例真值排在向量序 11~20 位，10 条候选接不住 */
const CANDIDATES = 20;

/** global 意图时额外从摘要层召回的候选数 */
const SUMMARY_CANDIDATES = 10;

/** 词法通道候选数：专名题通常 top 几就命中，10 条给 rerank 够用 */
const LEXICAL_CANDIDATES = 10;

export interface RetrievedChunk {
  level: number;
  novelTitle?: string;
  chapter: string;
  text: string;
  /** 向量相似度（rerank 前的原始分，用于对比调试） */
  vectorScore: number;
  /** rerank 相关度分（0~1，越高越相关；降级时无此字段） */
  rerankScore?: number;
  reranked: boolean;
}

function toChunk(c: { level: number; novelTitle?: string; chapter: string; text: string; similarity: number }): RetrievedChunk {
  return { level: c.level, novelTitle: c.novelTitle, chapter: c.chapter, text: c.text, vectorScore: c.similarity, reranked: false };
}

async function recall(query: string, novelId?: string, intent?: QueryIntent, keywords?: string[]) {
  // 游客请求只扫公开演示库（作用域由 HTTP 层通过 ALS 设置）
  const onlyPublic = ragScope.getStore()?.onlyPublic;
  // 词法通道消融开关（评测归因用）：DISABLE_LEXICAL=1 时退化为纯稠密召回
  const lexicalEnabled = process.env.DISABLE_LEXICAL !== '1';

  // 词法通道（无向量依赖，与稠密召回并行）
  const lexical = lexicalEnabled && keywords && keywords.length > 0
    ? searchNovelChunksByKeywords(keywords, LEXICAL_CANDIDATES, novelId, onlyPublic).catch((err) => {
        retrieveLog.warn({ err: err instanceof Error ? err.message.slice(0, 120) : String(err) }, '词法召回失败，退化为纯向量');
        return [];
      })
    : Promise.resolve([]);

  if (intent === 'global') {
    // 全局问题：原文候选 + 摘要层候选合并去重，一起进精排
    const [vector] = await embed([query]);
    const [base, summaries, kwHits] = await Promise.all([
      searchNovelChunks(vector, CANDIDATES, novelId, onlyPublic),
      searchNovelChunks(vector, SUMMARY_CANDIDATES, novelId, onlyPublic, true),
      lexical,
    ]);
    const merged = new Map<string, (typeof base)[number]>();
    for (const c of [...kwHits, ...summaries, ...base]) if (!merged.has(c.text)) merged.set(c.text, c);
    return [...merged.values()];
  }

  const [vector] = await embed([query]);
  const [base, kwHits] = await Promise.all([
    searchNovelChunks(vector, CANDIDATES, novelId, onlyPublic),
    lexical,
  ]);
  // RRF 思路简化版：两路候选按 text 去重合并（dense 序在前保序，词法命中靠后补位），
  // 排序质量交给 rerank——融合分数在这里不如精排有效
  const merged = new Map<string, (typeof base)[number]>();
  for (const c of [...base, ...kwHits]) if (!merged.has(c.text)) merged.set(c.text, c);
  return [...merged.values()];
}

async function rerankTop(
  query: string,
  candidates: { level: number; novelTitle?: string; chapter: string; text: string; similarity: number }[],
  topK: number,
): Promise<RetrievedChunk[]> {
  if (candidates.length === 0) return [];
  const docs = candidates.map((c) => `${c.novelTitle ?? ''} ${c.chapter}\n${c.text}`);
  try {
    const indices = await rerank(query, docs, topK);
    return indices.map((i) => ({
      ...candidates[i],
      vectorScore: candidates[i].similarity,
      reranked: true,
    }));
  } catch (err) {
    // 降级：rerank 挂了不阻断检索，退回向量序
    retrieveLog.warn({ err: err instanceof Error ? err.message : String(err) }, 'rerank 失败，降级为向量序');
    return candidates.slice(0, topK).map(toChunk);
  }
}

export async function retrieve(
  query: string,
  topK = 3,
  novelId?: string,
  intent?: QueryIntent,
  keywords?: string[],
): Promise<RetrievedChunk[]> {
  const candidates = await recall(query, novelId, intent, keywords);
  return rerankTop(query, candidates, topK);
}

/**
 * 多路检索（T4 查询分解）：问题 → 拆分子问题 → 逐个检索 → 合并去重 → 终排。
 * 多跳/全局问题单次检索必然漏，拆解后多路覆盖。仅 T4 启用，其余级别走单路。
 *
 * understood：调用方已做过查询理解时透传（避免重复 LLM 调用）；缺省内部补做。
 */
export async function retrieveMulti(
  query: string,
  topK = 3,
  novelId?: string,
  understood?: QueryUnderstanding,
): Promise<RetrievedChunk[]> {
  const scope = ragScope.getStore();
  if (scope?.tier !== 'T4') return retrieve(query, topK, novelId, understood?.intent);

  let intent: QueryIntent | undefined = understood?.intent;
  let subQueries: string[] = understood?.subQueries ?? [query];
  let keywords: string[] | undefined = understood?.keywords;
  if (!understood) {
    try {
      const u = await understandQuery(query);
      intent = u.intent;
      subQueries = u.subQueries;
      keywords = u.keywords;
    } catch (err) {
      retrieveLog.warn({ err: err instanceof Error ? err.message : String(err) }, '查询理解失败，回退单路');
    }
  }

  // 逐子问题检索 + 按 text 去重（不同子查询可能命中同一块）
  const merged = new Map<string, RetrievedChunk>();
  for (const q of subQueries) {
    for (const r of await retrieve(q, topK, novelId, intent, understood?.keywords)) {
      if (!merged.has(r.text)) merged.set(r.text, r);
    }
  }

  // 合并集大于 topK 时用 rerank 终排
  const list = [...merged.values()];
  if (list.length <= topK) return list;

  const docs = list.map((c) => `${c.novelTitle ?? ''} ${c.chapter}\n${c.text}`);
  try {
    const indices = await rerank(query, docs, topK);
    return indices.map((i) => ({ ...list[i], reranked: true }));
  } catch {
    return list.slice(0, topK);
  }
}
