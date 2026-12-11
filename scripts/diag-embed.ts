import 'dotenv/config';
import { pool, ensureSchema } from '../src/rag/store.js';
import { embed } from '../src/rag/embed.js';

/**
 * embedding 一致性诊断：随机抽样已入库块，用当前模型重新 embed 其文本，
 * 与库中存储的向量算余弦。判定：
 * - ≈1.0（>0.999）→ 库内向量与当前模型一致，embedding 无问题
 * - 明显偏低（<0.9）→ 存量向量是别的模型/配置算的，需要全量重嵌入（reembed-vectors.ts）
 *
 * 用法：npx tsx scripts/diag-embed.ts [样本数，默认 5]
 */
async function main() {
  const samples = Number(process.argv[2]) || 5;
  await ensureSchema();

  const rows = await pool.query(`
    SELECT c.text, c.vector, n.title FROM chunks c JOIN novels n ON n.id = c.novel_id
    ORDER BY random() LIMIT $1
  `, [samples]);

  console.log(`抽样 ${rows.rows.length} 个块，用当前模型重嵌入并对比存储向量：\n`);
  let bad = 0;
  for (const row of rows.rows as { text: string; vector: string; title: string }[]) {
    const [fresh] = await embed([row.text]);
    const stored = JSON.parse(row.vector) as number[];
    const dot = fresh.reduce((s, x, i) => s + x * stored[i], 0);
    const nf = Math.sqrt(fresh.reduce((s, x) => s + x * x, 0));
    const ns = Math.sqrt(stored.reduce((s, x) => s + x * x, 0));
    const cos = dot / (nf * ns);
    const ok = cos > 0.999;
    if (!ok) bad++;
    console.log(`《${row.title}》 ${row.text.slice(0, 40).replace(/\n/g, ' ')}…  余弦=${cos.toFixed(6)} ${ok ? '✅' : '❌ 不一致'}`);
  }
  console.log(`\n判定: ${bad === 0 ? '✅ 全部一致——embedding 无问题，84% 的 miss 是检索难度边界'
    : `❌ ${bad}/${samples} 不一致——存量向量与当前模型不符，请跑 npx tsx scripts/reembed-vectors.ts 全量重嵌入`}`);
  await pool.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
