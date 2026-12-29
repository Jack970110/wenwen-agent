import { AsyncLocalStorage } from 'node:async_hooks';
import { understandQuery, type QueryUnderstanding } from './decompose.js';
import { retrieve, retrieveMulti, type RetrievedChunk } from './retrieve.js';
import { getNovelByTitle } from './store.js';
import { ragScope } from './context.js';

/**
 * 检索预取（首 token 优化）：收到用户消息时立即并行执行"查询理解 + 检索"，
 * 与 agent 第一轮 LLM（决定调工具）同时进行——searchNovel 命中预取时，
 * 整个检索段从首 token 关键路径上消失。
 *
 * 生效条件：agent 传来的 query 与用户原话一致且 novelTitle 未指向别的书
 * （模型改写检索词或检索其他书时回退常规路径，正确性优先于速度）。
 */

export interface PrefetchResult extends QueryUnderstanding {
  /** null = 未检索（T1 全文注入模式 / 预取失败） */
  results: RetrievedChunk[] | null;
}

export interface PrefetchHandle {
  question: string;
  promise: Promise<PrefetchResult>;
}

const store = new AsyncLocalStorage<PrefetchHandle>();

/** 启动预取：必须在 ragScope.run 内调用（依赖 onlyPublic/tier 作用域） */
export function startPrefetch(question: string, focusTitle?: string): PrefetchHandle {
  const promise = (async (): Promise<PrefetchResult> => {
    try {
      const scope = ragScope.getStore();
      const u = await understandQuery(question, { decompose: scope?.tier === 'T4' });
      // T1 全文注入：检索无意义，agent 也不会调 searchNovel
      if (scope?.tier === 'T1') return { ...u, results: null };
      let novelId: string | undefined;
      if (focusTitle) {
        const novel = await getNovelByTitle(focusTitle);
        if (!novel || (scope?.onlyPublic && novel.owner !== 'public')) return { ...u, results: null };
        novelId = novel.id;
      }
      const results = scope?.tier === 'T4'
        ? await retrieveMulti(question, 3, novelId, u)
        : await retrieve(question, 3, novelId, u.intent, u.keywords);
      return { ...u, results };
    } catch {
      // 预取是纯增强：任何失败都退回常规路径
      return { intent: 'detail', subQueries: [question], keywords: [], results: null };
    }
  })();
  return { question, promise };
}

export function getPrefetch(): PrefetchHandle | undefined {
  return store.getStore();
}

export function runWithPrefetch<T>(handle: PrefetchHandle, fn: () => Promise<T>): Promise<T> {
  return store.run(handle, fn);
}
