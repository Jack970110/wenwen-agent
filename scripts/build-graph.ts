import { buildGraphByTitle } from '../src/rag/graph.js';
import { queryEntityRelations, queryRelationBetween, graphStats, clearGraph } from '../src/rag/graphStore.js';
import 'dotenv/config';

/**
 * 图谱构建/冒烟脚本。
 * 用法：
 *   npm run graph:build -- --book 《书名》 [--limit 10]   构建（limit 只取前 N 章摘要，冒烟用）
 *   npm run graph:build -- --book 《书名》 --query 赵玖    构建后查某实体关系（冒烟）
 *   npm run graph:build -- --book 《书名》 --pair 赵玖,岳飞  查两实体间关系
 *   npm run graph:build -- --book 《书名》 --clear        清空图谱
 */
async function main() {
  const arg = (name: string) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  // 布尔 flag 用 includes 判断：arg() 取"下一个 argv"，flag 排在末尾时会取到 undefined
  const flag = (name: string) => process.argv.includes(name);
  const book = arg('--book');
  if (!book) {
    console.error('用法：npm run graph:build -- --book 《书名》 [--limit N | --query 实体 | --pair A,B | --merge | --clear]');
    process.exit(1);
  }

  if (flag('--clear')) {
    const { getNovelByTitle } = await import('../src/rag/store.js');
    const novel = await getNovelByTitle(book);
    if (!novel) throw new Error(`书《${book}》不在库中`);
    await clearGraph(novel.id);
    console.log('图谱已清空');
    return;
  }

  if (flag('--merge')) {
    const { mergeEntities } = await import('../src/rag/graph.js');
    const { getNovelByTitle } = await import('../src/rag/store.js');
    const novel = await getNovelByTitle(book);
    if (!novel) throw new Error(`书《${book}》不在库中`);
    const r = await mergeEntities(novel.id);
    console.log(`归一完成：候选对 ${r.pairs}，合并 ${r.merged} 个实体`);
    const s = await graphStats(novel.id);
    console.log(`图谱统计：实体 ${s.entities}，关系 ${s.relations}`);
    return;
  }

  // 只查询（--query/--pair）不重建；构建仅在无查询 flag 时执行
  const queryOnly = arg('--query') || arg('--pair');
  const limit = queryOnly ? undefined : Number(arg('--limit')) || undefined;
  let stats = { entities: -1, relations: -1 };
  if (!queryOnly) {
    // onProgress 实时打印到 stderr：进度可见（不走 stdout 缓冲）
    stats = await buildGraphByTitle(book, limit, (done, total) => {
      process.stderr.write(`\r抽取进度: ${done}/${total} (${Math.round((done / total) * 100)}%)`);
      if (done === total) process.stderr.write('\n');
    });
    console.log(`图谱统计：实体 ${stats.entities}，关系 ${stats.relations}`);
  }

  const query = arg('--query');
  if (query) {
    const { getNovelByTitle } = await import('../src/rag/store.js');
    const novel = await getNovelByTitle(book)!;
    const r = await queryEntityRelations(novel!.id, query);
    if (!r) {
      console.log(`图谱中找不到「${query}」`);
      return;
    }
    console.log(`\n${r.entity.name}（${r.entity.type}）：${r.entity.description}`);
    for (const d of r.relations) {
      console.log(`  —${d.relation}— ${d.src.id === r.entity.id ? d.dst.name : d.src.name} [${d.evidenceChapter}]${d.description ? `：${d.description}` : ''}`);
    }
  }

  const pair = arg('--pair');
  if (pair) {
    const [a, b] = pair.split(',');
    const { getNovelByTitle } = await import('../src/rag/store.js');
    const novel = await getNovelByTitle(book)!;
    const r = await queryRelationBetween(novel!.id, a.trim(), b.trim());
    if (!r) {
      console.log(`图谱中找不到「${a}」或「${b}」`);
      return;
    }
    console.log(`\n${a} ↔ ${b}：`);
    for (const d of r.direct) console.log(`  直接：${d.src.name} —${d.relation}— ${d.dst.name} [${d.evidenceChapter}]`);
    for (const n of r.commonNeighbors.slice(0, 5)) {
      console.log(`  经由 ${n.neighbor.name}：${n.toA.src.name} —${n.toA.relation}— ${n.toA.dst.name}；${n.toB.src.name} —${n.toB.relation}— ${n.toB.dst.name}`);
    }
    if (r.direct.length === 0 && r.commonNeighbors.length === 0) console.log('  无直接边也无共同关联人');
  }
}

main().catch((err) => {
  console.error('❌ 失败:', err.message);
  process.exit(1);
});
