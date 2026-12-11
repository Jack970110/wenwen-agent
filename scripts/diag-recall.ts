import 'dotenv/config';
import { pool, ensureSchema } from '../src/rag/store.js';
import { embed } from '../src/rag/embed.js';

/**
 * 检索诊断：同一条查询，对比 HNSW 近似检索 vs 精确全表扫描。
 * 判别逻辑：
 * - 精确扫描命中、ANN 不命中 → 近似索引召回边界问题（调 ef_search 或弃用索引）
 * - 两者都不命中 → 向量/数据本身的问题（入库内容差异、embedding 差异）
 * - 两者都命中但 rerank 后掉出 topK → 精排问题
 *
 * 用法：npx tsx scripts/diag-recall.ts "查询" [期望章节名] [--ef 200]
 */

async function main() {
  const [query, expect, efFlag] = process.argv.slice(2);
  const ef = Number(process.argv[process.argv.indexOf('--ef') + 1]) || 100;
  if (!query) { console.error('用法: npx tsx scripts/diag-recall.ts "查询" [期望章节] [--ef 200]'); process.exit(1); }

  await ensureSchema();
  const [v] = await embed([query]);
  const vec = `[${v.join(',')}]`;

  const run = async (exact: boolean) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL hnsw.ef_search = ${ef}`);
      if (exact) await client.query('SET LOCAL enable_indexscan = off'); // 强制全表精确扫描
      const r = await client.query(`
        SELECT c.chapter, c.level, 1 - (c.vector <=> $1::vector) AS similarity
        FROM chunks c ORDER BY c.vector <=> $1::vector LIMIT 10
      `, [vec]);
      await client.query('COMMIT');
      return r.rows as { chapter: string; level: number; similarity: string }[];
    } finally { client.release(); }
  };

  const ann = await run(false);
  const exact = await run(true);
  const show = (rows: ReturnType<typeof run> extends Promise<infer T> ? T : never, label: string) => {
    console.log(`\n${label}:`);
    for (const r of rows) console.log(`  ${r.chapter} (L${r.level}, ${Number(r.similarity).toFixed(4)})`);
    if (expect) console.log(`  ${rows.some((r) => r.chapter === expect) ? '✅ 命中' : '❌ 未命中'} 期望「${expect}」`);
  };

  console.log(`查询: ${query}  |  ef_search=${ef}`);
  show(ann, 'ANN（HNSW 索引，线上实际路径）');
  show(exact, '精确扫描（暴力全表）');

  if (expect) {
    const inAnn = ann.some((r) => r.chapter === expect);
    const inExact = exact.some((r) => r.chapter === expect);
    console.log(`\n判别: ${!inAnn && inExact ? '→ 近似索引漏召回（索引/ef 问题，数据没问题）'
      : !inAnn && !inExact ? '→ 真值不在向量序前 10（向量表示/数据问题，与索引无关）'
      : '→ ANN 已命中，问题在精排环节'}`);
  }
  await pool.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
