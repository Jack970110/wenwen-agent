import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText } from 'ai';
import { analyzeTrendData, queryChaptersData } from '../../dataService.js';
import { findDatasetByName } from '../../datasets/store.js';
import { getNovelByTitle } from '../../rag/store.js';
import { retrieve } from '../../rag/retrieve.js';
import { ragScope } from '../../rag/context.js';
import type { JobContext } from '../runner.js';

/**
 * 剧本：阅读数据分析报告（平台层第一个剧本，验证 runner 用）。
 * 结构化管线：流程代码即流程（取数→找异常→读原文→合成报告），
 * 模型只负责最后的内容合成——确定性步骤不交给模型，可控可测。
 * 数据源是 datasets/chapter_stats 表（内置演示数据 seed 自 mockData；用户上传的 CSV 走同一张表），
 * 取数统一走 dataService——换数据来源时本文件不动。
 */

const zhipu = createOpenAICompatible({
  name: 'zhipu',
  baseURL: 'https://open.bigmodel.cn/api/paas/v4',
  apiKey: process.env.ZHIPU_API_KEY,
});

/** 单个章节的归因笔记：限定在目标书的范围内检索原文；书未入库时明确说明 */
async function attributeChapter(chapterTitle: string, novelTitle: string, signal: AbortSignal): Promise<string> {
/** 数据集名 → 知识库小说：精确匹配失败后按归一化名再试（「绍宋-阅读数据」→「绍宋」） */
async function resolveNovel(name: string) {
  return (await getNovelByTitle(name)) ?? (await getNovelByTitle(name.replace(/(阅读数据|数据集|数据|阅读)/g, '').replace(/[-_—·\s]+/g, '').trim()));
}

const novel = await resolveNovel(novelTitle);
  if (!novel) return `（《${novelTitle}》未入库，跳过原文归因——报告仅基于数据结论）`;
  const query = `${chapterTitle} 情节 内容`;
  const results = await retrieve(query, 2, novel.id);
  if (!results.length) return '（未检索到该章节相关原文，无法归因）';
  return results
    .map((r) => `【${r.novelTitle ?? novelTitle} · ${r.chapter}】${r.text.slice(0, 200)}`)
    .join('\n');
}

export async function runDataAnalysis(ctx: JobContext): Promise<string> {
  const novelTitle = (ctx.params.novelTitle as string) || '雪夜来客';

    // 游客边界：只许分析公开/自己的数据集，剧本内检索也走公开作用域
    const ds = findDatasetByName(novelTitle);
    if (ds && ctx.publicOnly && ds.owner !== 'public' && ds.owner !== ctx.owner) {
      throw new Error('没有权限分析该数据集');
    }
    return ragScope.run({ onlyPublic: ctx.publicOnly, tier: 'T2' }, async () => {
    // ---- 步骤 1：获取章节阅读数据（断点感知：重启后已 done 则直接复用落库产物）----
    const chapters = await ctx.resume<any[]>('获取章节阅读数据', async () => {
      if (ctx.signal.aborted) throw new Error('cancelled');
      const list = queryChaptersData(1, 99999, novelTitle) as any[];
      if (!list.length) throw new Error('没有可分析的章节数据');
      const span = `《${novelTitle}》第 ${list[0].chapterId}~${list[list.length - 1].chapterId} 章（共 ${list.length} 章）`;
      return {
        value: list,
        note: `${span}，阅读人数 ${list[0].readers7d} → ${list[list.length - 1].readers7d}，数据字段：阅读人数/完读率/净增追更`,
      };
    });
    if (!chapters.length) throw new Error('没有可分析的章节数据');
    const span = `《${novelTitle}》第 ${chapters[0].chapterId}~${chapters[chapters.length - 1].chapterId} 章（共 ${chapters.length} 章）`;

    // ---- 步骤 2：趋势与异常检测 ----
    const trend = await ctx.resume<any>('趋势与异常检测', async () => {
      if (ctx.signal.aborted) throw new Error('cancelled');
      const t = analyzeTrendData(chapters[0].chapterId, chapters[chapters.length - 1].chapterId, novelTitle) as any;
      if (t.error) throw new Error(t.error);
      const problems: { title: string; reason: string }[] = [
        { title: t.lowestFinishRate.chapter, reason: `完读率最低（${t.lowestFinishRate.rate}）` },
        ...t.chaptersLosingFollowers.map((c: any) => ({ title: c.chapter, reason: `追更净增 ${c.netFollow7d}` })),
      ].filter((c, i, arr) => arr.findIndex((x) => x.title === c.title) === i).slice(0, 3);
      const extra = (t.extraFindings as string[] | undefined)?.length ? '；' + (t.extraFindings as string[]).join('；') : '';
      return {
        value: t,
        note: `阅读人数变化 ${t.readerChangePercent}%；完读率最低：${t.lowestFinishRate.chapter}（${t.lowestFinishRate.rate}）；流失章节：${problems.map((c) => c.title).join('、')}${extra}`,
      };
    });

    const problemChapters: { title: string; reason: string }[] = [
      { title: trend.lowestFinishRate.chapter, reason: `完读率最低（${trend.lowestFinishRate.rate}）` },
      ...trend.chaptersLosingFollowers.map((c: any) => ({ title: c.chapter, reason: `追更净增 ${c.netFollow7d}` })),
    ].filter((c, i, arr) => arr.findIndex((x) => x.title === c.title) === i).slice(0, 3);

    // ---- 步骤 3：问题章节原文归因（subagent 思路的简化版：逐章检索原文）----
    const notes = await ctx.resume<string[]>('问题章节原文归因', async () => {
      if (ctx.signal.aborted) throw new Error('cancelled');
      const acc: string[] = [];
      for (const c of problemChapters) {
        const note = await attributeChapter(c.title, novelTitle, ctx.signal);
        acc.push(`◆ ${c.title}（${c.reason}）\n${note}`);
      }
      return { value: acc, note: `${problemChapters.length} 个问题章节均已检索原文并生成归因笔记` };
    });

    // ---- 步骤 4：生成分析报告（LLM 合成；模型不可用时降级为结构化摘要）----
    const markdown = await ctx.resume<string>('生成分析报告', async () => {
      if (ctx.signal.aborted) throw new Error('cancelled');
      const brief = JSON.stringify(trend, null, 2);
      try {
        const llm = await generateText({
          model: zhipu(process.env.MODEL_FAST || 'glm-4-flash'),
          abortSignal: ctx.signal,
          maxRetries: 2,
          system:
            '你是网文数据分析师。基于阅读数据概览（可能含评论/差评率/收入/字数等维度）和问题章节的原文笔记，输出一份简明的 markdown 分析报告：' +
            '## 数据表现（趋势概述，有额外维度的发现要提及，如章节长度与完读率的关系）\n## 问题诊断（逐个问题章节：数据异常 + 原文情节归因）\n## 修改建议（3 条以内，每条一句话）。' +
            '要求：结论先行、标注章节出处、笔记里没有的内容不编造。',
          prompt: `# 数据概览\n${brief}\n\n# 问题章节原文笔记\n${notes.join('\n\n')}`,
        });
        return { value: llm.text, note: `报告 ${llm.text.length} 字` };
      } catch (err) {
        // 降级：模型挂了/没配 key，报告退回纯数据结论——任务仍然成功，可用性优先
        const fallback = [
          '# 阅读数据分析报告（数据摘要版）', '',
          `> 注：模型合成步骤失败（${err instanceof Error ? err.message.slice(0, 80) : '未知错误'}），以下为结构化数据结论。`, '',
          `- 分析范围：${span}`,
          `- 阅读人数变化：${trend.readerChangePercent}%`,
          `- 完读率最低：${trend.lowestFinishRate.chapter}（${trend.lowestFinishRate.rate}）`,
          `- 追更流失章节：${trend.chaptersLosingFollowers.map((c: any) => `${c.chapter}（${c.netFollow7d}）`).join('、') || '无'}`,
        ].join('\n');
        return { value: fallback, note: `报告 ${fallback.length} 字（降级版）` };
      }
    });
    return markdown;
  });
}
