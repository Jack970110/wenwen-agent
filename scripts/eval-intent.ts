import { readFileSync } from 'node:fs';
import { understandQuery, type QueryIntent } from '../src/rag/decompose.js';
import 'dotenv/config';

/**
 * 意图分类评测：跑标注了 intent 的评测集，算分类准确率与混淆分布。
 * 用法：npm run eval-intent [--file data/eval-set.json]
 *
 * 用途：决定意图 hint 是否够格升级为硬路由——准确率 ≥90% 才考虑；
 * 同时观察 relation/global 两类（未来图查询支路的目标客群）的召回情况。
 */

const INTENTS: QueryIntent[] = ['detail', 'relation', 'global', 'stats'];

async function main() {
  const fileFlag = process.argv.indexOf('--file');
  const evalPath = fileFlag >= 0 ? process.argv[fileFlag + 1] : 'data/eval-intent.json';
  const evalSet = JSON.parse(readFileSync(evalPath, 'utf-8'));
  const cases: { q: string; intent: QueryIntent }[] = evalSet.cases;
  if (!cases.length) {
    console.error('评测集为空');
    process.exit(1);
  }

  console.log(`标注文件 ${evalPath}，评测集 ${cases.length} 条\n`);

  const confusion = new Map<QueryIntent, Map<QueryIntent, number>>();
  for (const i of INTENTS) confusion.set(i, new Map(INTENTS.map((j) => [j, 0])));
  let correct = 0;
  const details: string[] = [];

  for (const c of cases) {
    const u = await understandQuery(c.q, { decompose: false });
    confusion.get(c.intent)!.set(u.intent, (confusion.get(c.intent)!.get(u.intent) ?? 0) + 1);
    const hit = u.intent === c.intent;
    if (hit) correct++;
    if (!hit) details.push(`❌ ${c.q}\n   期望: ${c.intent} | 实际: ${u.intent}`);
  }

  details.forEach((d) => console.log(d + '\n'));

  // 混淆矩阵（行=期望，列=预测）
  console.log('混淆矩阵（行=期望 intent，列=预测）：');
  console.log('        ' + INTENTS.map((j) => j.padEnd(8)).join(''));
  for (const i of INTENTS) {
    const row = INTENTS.map((j) => String(confusion.get(i)!.get(j) ?? 0).padEnd(8));
    console.log(`${i.padEnd(8)}${row.join('')}`);
  }

  console.log(`──────────────`);
  console.log(`意图分类准确率: ${correct}/${cases.length} = ${((correct / cases.length) * 100).toFixed(0)}%`);
}

main().catch((err) => {
  console.error('❌ 评测失败:', err.message);
  process.exit(1);
});
