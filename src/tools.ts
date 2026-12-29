import { tool } from 'ai';
import { z } from 'zod';
import { queryChaptersData, analyzeTrendData, saveReportData } from './dataService.js';
import { getNovelByTitle, getNovelMeta, listNovels } from './rag/store.js';
import { retrieve, retrieveMulti } from './rag/retrieve.js';
import { understandQuery } from './rag/decompose.js';
import { queryEntityRelations, queryRelationBetween } from './rag/graphStore.js';
import { getPrefetch } from './rag/prefetch.js';
import { ragScope } from './rag/context.js';
import { retrieveLog } from './logger.js';

/**
 * 工具（Function Calling）是 Agent 的"手"：
 * 模型只决定"调用哪个工具、传什么参数"，真正的执行在你写的 execute 函数里。
 *
 * inputSchema 用 zod 定义参数：AI SDK 转成 JSON Schema 给模型看，
 * 运行时也会校验，不合法就不会执行。
 *
 * v2b 起：执行逻辑收敛到 dataService.js，本文件只保留协议适配层
 * （AI SDK 的 tool 包装）。同一份逻辑同时暴露给 MCP Server。
 */

/** 工具 1：查询章节数据 */
export const queryChapters = tool({
  description: '查询小说章节的阅读数据（阅读人数、完读率、追更变化等）。可按章节区间查询，不传区间则返回全部章节。',
  inputSchema: z.object({
    fromChapterId: z.number().int().describe('起始章节 id（含）'),
    toChapterId: z.number().int().optional().describe('结束章节 id（含），不传则只查起始那一章'),
  }),
  execute: async ({ fromChapterId, toChapterId }) =>
    queryChaptersData(fromChapterId, toChapterId),
});

/** 工具 2：趋势分析（纯计算，展示"工具可以是确定性代码"） */
export const analyzeTrend = tool({
  description: '对章节数据做趋势分析：找出完读率最低/最高的章节、阅读量变化趋势、追更净增为负的章节。',
  inputSchema: z.object({
    fromChapterId: z.number().int().describe('起始章节 id（含）'),
    toChapterId: z.number().int().describe('结束章节 id（含）'),
  }),
  execute: async ({ fromChapterId, toChapterId }) =>
    analyzeTrendData(fromChapterId, toChapterId),
});

/** 工具 3：生成结构化报告（把分析结果落成 JSON 报告，模拟"交付物"） */
export const generateReport = tool({
  description: '将分析结论保存为结构化数据报告，返回报告 id。分析完成后应调用此工具输出最终结论。',
  inputSchema: z.object({
    title: z.string().describe('报告标题'),
    conclusions: z.array(z.string()).describe('结论列表，每条一句话'),
    suggestions: z.array(z.string()).describe('改进建议列表，每条一句话'),
  }),
  execute: async ({ title, conclusions, suggestions }) =>
    saveReportData(title, conclusions, suggestions),
});

/** 工具 4：小说语义检索（RAG）——回答基于检索到的原文片段 */
export const searchNovel = tool({
  description: '在已入库的知识库（小说/文档）中做语义检索，返回与问题最相关的原文片段（含文档名和章节/段落出处）。用户问题涉及库中内容的事实性细节（人物、情节、概念、条款等）时必须先调用此工具。',
  inputSchema: z.object({
    query: z.string().describe('检索问题，如"主角在哪里发现了日记"或"退货政策是什么"'),
    novelTitle: z.string().optional().describe('文档名。用户指定了某份文档、或上下文明确在聊某份文档时传入；未指定则全库检索'),
    topK: z.number().int().min(1).max(10).optional().describe('返回片段数，默认 3'),
  }),
  execute: async ({ query, novelTitle, topK }) => {
    const scope = ragScope.getStore();
    // T1 全文注入模式：正文已在上下文里，检索无意义
    if (scope?.tier === 'T1') {
      return { message: '该文档为全文注入模式，请直接基于上下文回答，无需检索' };
    }
    const onlyPublic = scope?.onlyPublic;
    // 按书名解析 novelId：书名不存在/无权访问时明确报错，防止模型幻觉出书名后静默全库检索
    let novelId: string | undefined;
    if (novelTitle) {
      const novel = await getNovelByTitle(novelTitle);
      if (!novel || (onlyPublic && novel.owner !== 'public')) {
        const available = await listNovels(onlyPublic ? 'guest' : 'admin');
        return { message: `知识库中没有《${novelTitle}》这份文档`, available: available.map((n) => n.title) };
      }
      novelId = novel.id;
    }
    // 预取命中：用户消息进来时已并行完成了"查询理解 + 检索"——
    // 匹配规则：归一化后字符 bigram 重叠率 ≥0.5 即视为"检索目标一致"
    // （模型改写检索词很常见：删词/换序/同义，子串匹配接不住；重叠率对这类改写鲁棒）。
    // 指向其他书或完全无关的查询（重叠率低）回退常规路径，正确性优先。
    const prefetch = getPrefetch();
    const scopeTitle = ragScope.getStore()?.focusTitle;
    const norm = (s: string) => s.replace(/[\s，。？！、：；"'（）【】《》?!,.:;'"()[\]<>]/g, '');
    const bigrams = (s: string) => {
      const set = new Set<string>();
      for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
      return set;
    };
    const nAgent = norm(query);
    const prefetchUsable = prefetch
      && nAgent.length >= 2
      && (!novelTitle || novelTitle === scopeTitle)
      && (() => {
        const a = bigrams(nAgent);
        const b = bigrams(norm(prefetch.question));
        let hit = 0;
        for (const g of a) if (b.has(g)) hit++;
        return hit / a.size >= 0.5;
      })();
    if (prefetchUsable) {
      const pre = await prefetch!.promise;
      if (pre.results !== null) {
        retrieveLog.info({ intent: pre.intent, hits: pre.results.length, prefetched: true, agentQuery: query }, 'searchNovel 命中预取');
        return pre.results.length ? pre.results : { message: '未检索到相关内容' };
      }
    }
    // 查询理解（T2+ 统一走一次快模型调用）：意图作检索 hint（global 合并摘要层候选），
    // T4 同时拿子问题拆解。失败内部回退 detail+原问题，不阻断检索。
    let understood;
    try {
      understood = await understandQuery(query, { decompose: ragScope.getStore()?.tier === 'T4' });
      retrieveLog.info({ intent: understood.intent, subQueries: understood.subQueries.length }, '查询理解完成');
    } catch (err) {
      retrieveLog.warn({ err: err instanceof Error ? err.message : String(err) }, '查询理解失败，直检');
    }
    // T4 大型书：子问题多路检索合并精排；其余级别单路（global 意图合并摘要层候选，关键词走词法通道）
    const results = ragScope.getStore()?.tier === 'T4'
      ? await retrieveMulti(query, topK ?? 3, novelId, understood)
      : await retrieve(query, topK ?? 3, novelId, understood?.intent, understood?.keywords);
    return results.length ? results : { message: '未检索到相关内容' };
  },
});

/** 工具 5：结构信息——统计类问题的数据源（多少章或多少段/多少字/结构列表） */
export const getNovelInfo = tool({
  description: '返回知识库文档的结构元数据：总章节数（全局计数，每卷重置编号也会正确统计；无章节结构的文档为段落数）、总字数、完整章节/段落列表。统计类问题（多少章或多少段/多少字/整体结构）必须调用此工具。注意：本工具不包含任何情节或内容细节——故事讲了什么、人物、情节类问题请调用 searchNovel，不要只调本工具就作答。',
  inputSchema: z.object({
    novelTitle: z.string().describe('文档名'),
  }),
  execute: async ({ novelTitle }) => {
    const onlyPublic = ragScope.getStore()?.onlyPublic;
    const novel = await getNovelByTitle(novelTitle);
    if (!novel || (onlyPublic && novel.owner !== 'public')) {
      const available = await listNovels(onlyPublic ? 'guest' : 'admin');
      return { message: `知识库中没有《${novelTitle}》这份文档`, available: available.map((n) => n.title) };
    }
    const meta = await getNovelMeta(novel.id);
    if (!meta) return { message: `《${novelTitle}》暂无结构信息（可能入库时未生成）` };
    const isSection = meta.structureType === 'section';
    return {
      title: novel.title,
      totalChapters: meta.totalChapters,
      totalChars: meta.totalChars,
      chapterList: meta.chapterList,
      note: isSection
        ? '该文本没有章节结构（文档类），按段落切分；totalChapters 为段落数，chapterList 的 label 是段落编号'
        : 'totalChapters 为全局计数；如原文按卷重置编号，以全局计数为准',
    };
  },
});

/** 工具 6：实体关系图查询（GraphRAG）——人物/势力之间的关系边，带原文出处 */
export const queryRelations = tool({
  description: '查询知识库中实体（人物/势力/地点等）之间的关系图谱。适用于关系类问题：A和B什么关系、A认识哪些人、A和B有什么间接联系。传一个名字返回该实体的全部关系边；传两个名字返回二者的直接关系及共同关联人（间接关系）。每条关系带章节出处。',
  inputSchema: z.object({
    novelTitle: z.string().describe('文档名'),
    entityA: z.string().describe('实体名（人物/势力/地点等，支持别名）'),
    entityB: z.string().optional().describe('第二个实体名。传入时查询两个实体间的关系；不传则返回 entityA 的全部关系'),
  }),
  execute: async ({ novelTitle, entityA, entityB }) => {
    const onlyPublic = ragScope.getStore()?.onlyPublic;
    const novel = await getNovelByTitle(novelTitle);
    if (!novel || (onlyPublic && novel.owner !== 'public')) {
      const available = await listNovels(onlyPublic ? 'guest' : 'admin');
      return { message: `知识库中没有《${novelTitle}》这份文档`, available: available.map((n) => n.title) };
    }
    if (entityB) {
      const r = await queryRelationBetween(novel.id, entityA, entityB);
      if (!r) return { message: `图谱中找不到「${entityA}」或「${entityB}」（该书可能未构建图谱，或实体名不在库中，可尝试 searchNovel 检索原文）` };
      return {
        direct: r.direct.map((d) => ({
          relation: d.relation,
          description: d.description,
          from: d.src.name,
          to: d.dst.name,
          出处: d.evidenceChapter,
        })),
        indirect: r.commonNeighbors.map((n) => ({
          via: n.neighbor.name,
          A与via: `${n.toA.src.name} —${n.toA.relation}— ${n.toA.dst.name}`,
          B与via: `${n.toB.src.name} —${n.toB.relation}— ${n.toB.dst.name}`,
          出处: n.toA.evidenceChapter ?? n.toB.evidenceChapter,
        })),
      };
    }
    const r = await queryEntityRelations(novel.id, entityA);
    if (!r) return { message: `图谱中找不到「${entityA}」（该书可能未构建图谱，或实体名不在库中，可尝试 searchNovel 检索原文）` };
    return {
      entity: { name: r.entity.name, type: r.entity.type, description: r.entity.description, aliases: r.entity.aliases },
      relations: r.relations.map((d) => ({
        relation: d.relation,
        对方: d.src.id === r.entity.id ? d.dst.name : d.src.name,
        description: d.description,
        出处: d.evidenceChapter,
      })),
    };
  },
});

/**
 * 图工具开关：默认下线（ENABLE_GRAPH_TOOL=1 显式开启）。
 * 消融实验（eval-graph.json，19 事实点 × 3 配置）证实：agent 遇 relation 意图
 * 会优先调 queryRelations 并依赖图边作答，当前图质量（谓语噪声、事件边不全）
 * 使全局/关系题从 58% 掉到 37%——图质量升级（谓语清洗/社区层）前不默认暴露。
 */
const withGraphTool = process.env.ENABLE_GRAPH_TOOL === '1';

export const allTools = {
  queryChapters,
  analyzeTrend,
  generateReport,
  searchNovel,
  getNovelInfo,
  ...(withGraphTool ? { queryRelations } : {}),
};
