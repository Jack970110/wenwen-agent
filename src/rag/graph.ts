import { generateText } from 'ai';
import { pool, getNovelByTitle } from './store.js';
import { getClient } from './summarize.js';
import { upsertEntity, insertRelation, graphStats, mergeEntity } from './graphStore.js';
import { envPositive, mapPool } from './util.js';
import { logger } from '../logger.js';

/**
 * GraphRAG 抽取管道：章摘要（level 1）→ 实体/关系 → graph_entities / graph_relations。
 *
 * 为什么输入是章摘要不是原文：T4 一本书几百章，按原文抽要数百次 LLM 调用；
 * 章摘要（~300 字/章）把输入量缩一个量级，代价是漏抽长尾闲笔——图支路只服务
 * relation/global 意图，不承担细节题，可接受。
 *
 * 为什么不在这里做社区聚类/摘要：先验证实体关系查询的价值，社区层是后续增量
 * （见 graphStore.ts 注释）。
 */

const GRAPH_CONCURRENCY = envPositive('GRAPH_CONCURRENCY', 12);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 限流类错误识别（AI SDK 抛 AI_APICallError，带 statusCode；网关文案兜底） */
function isRateLimit(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const status = (err as { statusCode?: number }).statusCode;
  return status === 429 || /429|rate.?limit|访问量过大|限流|too many requests/i.test(msg);
}

const EXTRACT_SYSTEM = `你是小说知识图谱构建器。从给定章节摘要中抽取实体和关系。
实体类型：人物、势力、地点、物品、事件。
规则：
1. 只抽取该章摘要中明确出现/被提及的实体，不要臆造
2. 实体用最常见的称呼做主名，其余称呼放进 aliases（如主名"赵玖"，aliases ["官家"]）
3. 关系必须有依据（该章摘要中出现或可直推），relation 用 2-4 字谓语（如"结义""敌对""师徒""效忠"）
4. description 一句话
只输出 JSON，格式：
{"entities":[{"name":"...","aliases":["..."],"type":"人物","description":"..."}],"relations":[{"src":"实体名","dst":"实体名","relation":"...","description":"..."}]}
不要任何其他内容。`;

interface ExtractedEntity {
  name: string;
  aliases?: string[];
  type?: string;
  description?: string;
}
interface ExtractedRelation {
  src: string;
  dst: string;
  relation: string;
  description?: string;
}

interface ChapterSummaryRow {
  chapter: string;
  text: string;
}

/** 拉某书全部章摘要（level 1；无则回退原文块 level 0 的前 GRAPH_CONCURRENCY*10 章粒度不适用，直接用原文块按章聚合由调用方保证） */
async function loadChapterSummaries(novelId: string): Promise<ChapterSummaryRow[]> {
  const r = await pool.query(
    `SELECT chapter, text FROM chunks WHERE novel_id = $1 AND level = 1 ORDER BY idx`,
    [novelId],
  );
  return r.rows as ChapterSummaryRow[];
}

/** 单章抽取：LLM 调用 + 解析，失败返回 null（单章失败不中断整体） */
async function extractChapter(
  chapter: string,
  summary: string,
): Promise<{ entities: ExtractedEntity[]; relations: ExtractedRelation[] } | null> {
  try {
    const result = await generateText({
      model: getClient()(process.env.MODEL_FAST || 'glm-4-flash'),
      system: EXTRACT_SYSTEM,
      prompt: `章节：${chapter}\n摘要：\n${summary}`,
      maxRetries: 2,
    });
    const match = result.text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    const obj = JSON.parse(match[0]) as {
      entities?: ExtractedEntity[];
      relations?: ExtractedRelation[];
    };
    return {
      entities: (obj.entities ?? []).filter((e) => e.name),
      relations: (obj.relations ?? []).filter((r) => r.src && r.dst && r.relation),
    };
  } catch (err) {
    // 限流错误上抛：自适应并发池需要感知降速；其余错误单章跳过不中断整体
    if (isRateLimit(err)) throw err;
    logger.warn({ chapter, err: err instanceof Error ? err.message.slice(0, 120) : String(err) }, '图抽取单章失败，跳过');
    return null;
  }
}

/** 实体归一：给定的名字（可能是别名）→ 已入库实体 id；找不到则建新实体 */
async function resolveEntityId(
  novelId: string,
  name: string,
  fallback: ExtractedEntity | undefined,
  cache: Map<string, number>,
  chapter: string,
): Promise<number | undefined> {
  if (cache.has(name)) return cache.get(name)!;
  const created = await upsertEntity(novelId, {
    name: fallback?.name ?? name,
    aliases: fallback?.aliases,
    type: fallback?.type,
    description: fallback?.description,
    firstChapter: chapter,
  });
  cache.set(created.name, created.id);
  for (const a of created.aliases) cache.set(a, created.id);
  if (fallback?.aliases) for (const a of fallback.aliases) cache.set(a, created.id);
  return created.id;
}

/**
 * 构建某书的实体关系图。
 * 幂等：不清空旧图——实体/关系全部 upsert（ON CONFLICT 补缺/去重），重复构建只会补全不会破坏；
 * 清空走独立的 clearGraph（--clear），避免误触发的构建把已归一的图抹掉。
 * 返回 { entities, relations } 统计。
 */
export async function buildGraph(
  novelId: string,
  opts?: { limitChapters?: number; onProgress?: (done: number, total: number) => void },
): Promise<{ entities: number; relations: number }> {
  const summaries = await loadChapterSummaries(novelId);
  const target = opts?.limitChapters ? summaries.slice(0, opts.limitChapters) : summaries;
  if (target.length === 0) {
    throw new Error('该书没有章摘要层（level 1），无法构建图——GraphRAG 仅支持 T3/T4 书（先入库生成摘要层）');
  }

  const t0 = Date.now();
  let done = 0;

  // 自适应并发池：max 个 worker 常驻，有效并发 limit 动态浮动——
  // 撞限流（429）→ limit 减半 + 冷却退避；连续成功 → 逐档爬回 max。
  // 比 mapPool 固定并发好：限流时不硬撞（浪费重试），不限流时吃满额度。
  let limit = GRAPH_CONCURRENCY;
  let active = 0;
  let successStreak = 0;
  const extracted = await new Promise<{ chapter: string; entities: ExtractedEntity[]; relations: ExtractedRelation[] }[]>((resolve) => {
    const results: { chapter: string; entities: ExtractedEntity[]; relations: ExtractedRelation[] }[] = [];
    const spawn = () => {
      for (let w = 0; w < GRAPH_CONCURRENCY; w++) {
        void (async () => {
          while (true) {
            const i = nextIdx;
            if (i >= target.length) return;
            // 有效并发外的 worker 等待（200ms 轮询，粒度足够）
            if (active >= limit) { await sleep(200); continue; }
            nextIdx++;
            active++;
            const s = target[i];
            try {
              const r = await extractChapter(s.chapter, s.text);
              successStreak++;
              // 连续 10 次成功且未达上限 → 并发 +1 爬回
              if (successStreak >= 10 && limit < GRAPH_CONCURRENCY) {
                limit++;
                successStreak = 0;
                logger.info({ limit }, '无限流，并发上调');
              }
              if (r) results.push({ chapter: s.chapter, ...r });
            } catch (err) {
              // extractChapter 只上抛限流错误：并发减半 + 冷却
              if (isRateLimit(err)) {
                limit = Math.max(1, Math.floor(limit / 2));
                successStreak = 0;
                logger.warn({ limit, chapter: s.chapter }, '撞限流，并发下调');
                await sleep(3000);
              }
              // 其余已在 extractChapter 内记录并返回 null
            } finally {
              active--;
              done++;
              opts?.onProgress?.(done, target.length);
              if (done % 25 === 0 || done === target.length) {
                logger.info({ done, total: target.length, pct: `${Math.round((done / target.length) * 100)}%`, limit }, '图谱抽取进度');
              }
              if (done === target.length) resolve(results);
            }
          }
        })();
      }
    };
    let nextIdx = 0;
    spawn();
  });

  // 串行落库：实体归一依赖 cache，避免并发 upsert 打架
  const cache = new Map<string, number>();
  const entityIds = new Set<number>();
  let relCount = 0;
  for (const batch of extracted) {
    if (!batch) continue;
    for (const e of batch.entities) {
      const id = await resolveEntityId(novelId, e.name, e, cache, batch.chapter);
      if (id) entityIds.add(id);
    }
    for (const r of batch.relations) {
      // 宽松归一：src/dst 名做精确+去空白匹配，匹配不上就用抽取信息直接建
      const norm = (n: string) => n.replace(/\s+/g, '');
      const srcInfo = batch.entities.find((e) => norm(e.name) === norm(r.src));
      const dstInfo = batch.entities.find((e) => norm(e.name) === norm(r.dst));
      const srcId = await resolveEntityId(novelId, norm(r.src), srcInfo, cache, batch.chapter);
      const dstId = await resolveEntityId(novelId, norm(r.dst), dstInfo, cache, batch.chapter);
      if (srcId && dstId && srcId !== dstId) {
        await insertRelation(novelId, {
          srcId, dstId, relation: r.relation.trim(), description: r.description, evidenceChapter: batch.chapter,
        });
        relCount++;
      }
    }
  }

  const stats = await graphStats(novelId);
  logger.info(
    { novelId, chapters: target.length, ms: Date.now() - t0, ...stats, extractedRelations: relCount },
    '图谱构建完成',
  );
  return stats;
}

/** 按书名构建（脚本/工具入口） */
export async function buildGraphByTitle(
  title: string,
  limitChapters?: number,
  onProgress?: (done: number, total: number) => void,
) {
  const novel = await getNovelByTitle(title);
  if (!novel) throw new Error(`书《${title}》不在库中`);
  return buildGraph(novel.id, { limitChapters, onProgress });
}

/* ───────────── 实体归一（构建后清理） ───────────── */

interface EntityRow {
  id: number;
  name: string;
  aliases: string[];
  type?: string;
  description?: string;
}

/** 候选重复对：名字互相包含 / 共享别名（同书范围内） */
async function findDuplicateCandidates(novelId: string): Promise<[EntityRow, EntityRow][]> {
  const r = await pool.query(
    `SELECT id, name, aliases, type, description FROM graph_entities WHERE novel_id = $1`,
    [novelId],
  );
  const ents: EntityRow[] = r.rows.map((row) => ({
    id: row.id,
    name: row.name,
    aliases: row.aliases ?? [],
    type: row.type ?? undefined,
    description: row.description ?? undefined,
  }));
  const pairs: [EntityRow, EntityRow][] = [];
  for (let i = 0; i < ents.length; i++) {
    for (let j = i + 1; j < ents.length; j++) {
      const a = ents[i], b = ents[j];
      const aNames = new Set([a.name, ...a.aliases]);
      const bNames = new Set([b.name, ...b.aliases]);
      // 名包含（"赵玖" ⊂ "赵宋官家赵玖"）或共享别名。
      // 包含要求短名 ≥2 字：单字名（"金"）是几百个名字的子串，会把整个图串成一个候选组
      const contains = Math.min(a.name.length, b.name.length) >= 2
        && (a.name.includes(b.name) || b.name.includes(a.name));
      const sharedAlias = [...aNames].some((n) => bNames.has(n));
      if (contains || sharedAlias) pairs.push([a, b]);
    }
  }
  return pairs;
}

/**
 * 实体归一 v2：逐对裁决。
 * 为什么不用聚组裁决：候选对经并查集传递会串成几百个实体的巨组
 * （"赵玖"作为别名挂多个实体 → 全部连通），一次裁决 = 无关实体一锅端。
 * 逐对 = 每次只看 2 个实体，判断准、prompt 小、可并发；合并串行执行，
 * 并查集式的合并后果由 redirect 映射承担（被并方后续候选自动重定向）。
 */
export async function mergeEntities(novelId: string): Promise<{ pairs: number; merged: number }> {
  const pairs = await findDuplicateCandidates(novelId);
  if (pairs.length === 0) return { pairs: 0, merged: 0 };

  // 并发裁决每对（只读，不打架）；限流由 AI SDK 重试兜底，失败保守不合并
  const judged = await mapPool(pairs, 8, async ([a, b]) => {
    let decision: { merge: boolean; mainName?: string } | null = null;
    try {
      const result = await generateText({
        model: getClient()(process.env.MODEL_FAST || 'glm-4-flash'),
        system: `你是知识图谱实体消歧器。判断两个实体是否指同一对象（同书内）。
- 同一对象（如"赵玖"与"赵宋官家赵玖"都是主角本人；"赵官家"与"赵宋官家赵玖"）：merge=true，并给出最常用、最简洁的称呼做主名
- 不同对象（同名配角、包含关系的不同势力，如"金国"与"金军"、"岳飞"与"岳家军"）：merge=false
只输出 JSON：{"merge":true,"mainName":"..."} 或 {"merge":false}。不要其他内容。`,
        prompt: JSON.stringify({
          a: { name: a.name, aliases: a.aliases, type: a.type, description: a.description?.slice(0, 80) },
          b: { name: b.name, aliases: b.aliases, type: b.type, description: b.description?.slice(0, 80) },
        }),
        maxRetries: 2,
      });
      const m = result.text.match(/\{[\s\S]*\}/);
      if (m) decision = JSON.parse(m[0]) as { merge: boolean; mainName?: string };
    } catch (err) {
      logger.warn({ a: a.name, b: b.name, err: err instanceof Error ? err.message.slice(0, 80) : String(err) }, '实体对裁决失败，跳过');
    }
    return decision?.merge ? ([a, b, decision.mainName] as const) : null;
  });

  // 串行执行合并：redirect 映射让链式候选（A←B 之后又来 B←C）正确落到保留实体
  const redirect = new Map<number, number>();
  const resolveId = (id: number): number => {
    let cur = id;
    while (redirect.has(cur)) cur = redirect.get(cur)!;
    return cur;
  };
  let merged = 0;
  for (const item of judged) {
    if (!item) continue;
    const [a, b, mainName] = item;
    const aId = resolveId(a.id);
    const bId = resolveId(b.id);
    if (aId === bId) continue; // 已通过前序合并连通
    // 主名所在者为保留方；无匹配或未指明时保留描述更长者
    let keep = a;
    if (mainName) {
      if (b.name === mainName || b.aliases.includes(mainName)) keep = b;
      else keep = a;
    } else if ((b.description?.length ?? 0) > (a.description?.length ?? 0)) keep = b;
    const other = keep === a ? b : a;
    const keepId = keep === a ? aId : bId;
    // 主名修正：裁决主名与保留方名不同时，改名并把旧名并入别名
    if (mainName && mainName !== keep.name && mainName.length >= 1) {
      try {
        await pool.query(
          `UPDATE graph_entities SET name = $1, aliases = (
             SELECT COALESCE(array_agg(DISTINCT x), '{}') FROM unnest(aliases || ARRAY[$2]) AS x
           ) WHERE id = $3 AND novel_id = $4`,
          [mainName, keep.name, keepId, novelId],
        );
      } catch (err) {
        // 主名撞 UNIQUE（别的实体已叫这名）：放弃改名，仍执行合并
        logger.warn({ mainName, err: err instanceof Error ? err.message.slice(0, 80) : String(err) }, '主名改名冲突，保留原名');
      }
    }
    try {
      await mergeEntity(novelId, keepId, resolveId(other.id));
      redirect.set(other.id, keepId);
      merged++;
    } catch (err) {
      logger.warn({ keep: keep.name, other: other.name, err: err instanceof Error ? err.message.slice(0, 80) : String(err) }, '实体合并失败，跳过');
    }
  }
  logger.info({ novelId, pairs: pairs.length, merged }, '实体归一完成');
  return { pairs: pairs.length, merged };
}
