import { randomUUID } from 'node:crypto';
import {
  acquireTaskLease, createTaskRow, finishTaskRow, getTaskArtifacts, getTaskRow, isTaskCancelRequested,
  isTaskLeaseHolder, listInterruptedTaskRows, listTaskRows, releaseTaskLease, renewTaskLease,
  requestTaskCancel, saveTaskArtifact, updateTaskSteps, deleteTaskRow,
  type TaskRow, type TaskStep,
} from '../db.js';
import { runDataAnalysis } from './jobs/dataAnalysis.js';
import { runNovelAnalysis } from './jobs/novelAnalysis.js';
import { chatLog } from '../logger.js';

/**
 * 长任务平台层：受理 → 后台执行 → 步骤进度/产物落库 → 产物落库。
 * 剧本（jobs/）只定义「步骤做什么」，状态机、断点信息、取消都收敛在这里。
 *
 * v2 恢复语义（服务重启/接管）：
 * - 执行权由「租约」仲裁（tasks.lease_until/lease_owner）：执行方心跳续租，
 *   租约过期 = 前任进程确实不在了，其他进程可原子抢占。
 * - 步骤是重放单元：剧本用 ctx.resume(name, fn) 包住每个步骤——
 *   fn 正常执行则产物落 task_artifacts；重启后同步骤 done 且有产物 → 直接复用，
 *   不重算（LLM 步骤不重复烧钱，写报告类副作用天然幂等）。
 * - 启动时 resumeInterruptedTasks() 接管所有租约过期的 running 任务续跑。
 * v1 进程内执行（单容器部署足够）；需要独立扩容时把 runner 拆成 worker 进程，接口不变。
 */

/** 执行方身份（进程实例级）：租约持有者标识，重启后是新身份，旧租约自然过期 */
const NODE_ID = `node-${randomUUID().slice(0, 8)}`;

/** 租约时长与心跳间隔：心跳 3 次续租机会内覆盖整个租约窗口，
 * 前任死亡判定延迟 = 租约时长（45s），代价可控 */
const LEASE_SECONDS = 45;
const HEARTBEAT_MS = 15_000;

/** 剧本执行上下文：runner 传给剧本，剧本通过它汇报进度/复用断点产物 */
export interface JobContext {
  taskId: string;
  /** 任务归属者（数据集等 owner 作用域资源的可见性判断用） */
  owner: string;
  /** 游客创建的任务：剧本只允许访问公开书/公开数据集（防私有库越权） */
  publicOnly: boolean;
  /** 用户取消 / 服务关闭时置位，剧本在每个步骤边界检查 */
  signal: AbortSignal;
  /** 把当前步骤标为 running 并落库 */
  beginStep(name: string): Promise<void>;
  /** 完成当前步骤，携带中间产物摘要（前端展开可看） */
  finishStep(note?: string): Promise<void>;
  /** 当前任务参数（如聚焦的书名） */
  params: Record<string, unknown>;
  /**
   * 断点感知的步骤执行：该步骤已 done 且产物已落库 → 直接返回产物（跳过重算）；
   * 否则执行 fn，note 与产物一并落库。每个步骤的重放单元就是 fn——
   * fn 内部抛错/中断则整步重跑，done 但无产物的步骤同样重跑。
   */
  resume<T>(name: string, fn: () => Promise<{ value: T; note: string }>): Promise<T>;
}

type Job = (ctx: JobContext) => Promise<string>;

/** 剧本注册表：新增长任务场景 = 在 jobs/ 加文件 + 这里注册一行。
 * title 支持函数形式：按任务参数生成（如拼上数据源名），受理时求值一次 */
const JOBS: Record<string, { job: Job; title: string | ((params: Record<string, unknown>) => string); steps: string[] }> = {
  dataAnalysis: {
    job: runDataAnalysis,
    title: (p) => `《${(p.novelTitle as string) || '未知数据源'}》阅读数据分析报告`,
    steps: ['获取章节阅读数据', '趋势与异常检测', '问题章节原文归因', '生成分析报告'],
  },
  novelAnalysis: {
    job: runNovelAnalysis,
    title: (p) => `《${(p.novelTitle as string) || '未知作品'}》小说文本分析报告`,
    steps: ['生成文本画像', '编辑标准研判', '生成分析报告'],
  },
};

/** 进程内的取消句柄：taskId → AbortController */
const controllers = new Map<string, AbortController>();

export function startTask(type: string, owner: string, params: Record<string, unknown> = {}, publicOnly = false): TaskRow {
  const spec = JOBS[type];
  if (!spec) throw new Error(`未知任务类型: ${type}（可用: ${Object.keys(JOBS).join(', ')}）`);

  const id = `TASK-${Date.now().toString(36).toUpperCase()}`;
  const title = typeof spec.title === 'function' ? spec.title(params) : spec.title;
  const steps: TaskStep[] = spec.steps.map((name) => ({ name, status: 'pending' }));
  createTaskRow(id, type, title, owner, steps, params, publicOnly);
  acquireTaskLease(id, NODE_ID, LEASE_SECONDS); // 新任务无竞争，必抢到

  const controller = new AbortController();
  controllers.set(id, controller);

  // 后台执行：受理即返回，进度走轮询。失败/取消都不抛出——状态已落库
  void execute(id, type, spec, steps, owner, params, controller, publicOnly, new Map());
  return getTaskRow(id, owner)!;
}

async function execute(
  id: string,
  type: string,
  spec: { job: Job },
  steps: TaskStep[],
  owner: string,
  params: Record<string, unknown>,
  controller: AbortController,
  publicOnly: boolean,
  artifacts: Map<string, string>,
) {
  let cursor = -1; // 当前正在执行的步骤下标
  const persist = () => updateTaskSteps(id, steps);
  /** 租约丢失（被其他节点接管）：此时不得再写任务状态，否则会踩掉接管方的进度 */
  let leaseLost = false;

  // 心跳：续租 + 轮询跨节点取消标记。任一失败 → 本地 abort，剧本在步骤边界退出
  const heartbeat = setInterval(async () => {
    try {
      if (isTaskCancelRequested(id)) {
        chatLog.info({ taskId: id }, '收到跨节点取消标记，中止执行');
        controller.abort();
        return;
      }
      if (!renewTaskLease(id, NODE_ID, LEASE_SECONDS)) {
        leaseLost = true;
        chatLog.warn({ taskId: id, node: NODE_ID }, '租约续期失败（已被其他节点接管），本地中止');
        controller.abort();
      }
    } catch (err) {
      chatLog.error({ taskId: id, err: String(err).slice(0, 200) }, '心跳异常');
    }
  }, HEARTBEAT_MS);

  const ctx: JobContext = {
    taskId: id,
    owner,
    publicOnly,
    signal: controller.signal,
    params,
    async beginStep(name) {
      cursor = steps.findIndex((s) => s.name === name);
      if (cursor >= 0) {
        steps[cursor].status = 'running';
        await persist();
      }
    },
    async finishStep(note) {
      if (cursor >= 0) {
        steps[cursor].status = 'done';
        steps[cursor].note = note;
        await persist();
      }
    },
    async resume<T>(name: string, fn: () => Promise<{ value: T; note: string }>): Promise<T> {
      // 断点复用：该步骤已 done 且产物在库 → 不重算（LLM 步骤不重复烧钱）
      const cached = artifacts.get(name);
      const prev = steps.find((s) => s.name === name);
      if (prev?.status === 'done' && cached !== undefined) {
        return JSON.parse(cached) as T;
      }
      await ctx.beginStep(name);
      const { value, note } = await fn();
      // 先落产物再标 done：崩溃窗口内「done 但无产物」会被 resume 判定为未完成而重跑
      saveTaskArtifact(id, name, JSON.stringify(value));
      await ctx.finishStep(note);
      return value;
    },
  };

  try {
    const result = await spec.job(ctx);
    if (controller.signal.aborted) {
      // 用户/系统取消（租约还在自己手上才写状态；租约丢了说明接管方已接手，不踩）
      if (isTaskLeaseHolder(id, NODE_ID)) finishTaskRow(id, 'cancelled');
    } else {
      finishTaskRow(id, 'done', result);
    }
  } catch (err) {
    if (controller.signal.aborted) {
      if (leaseLost) {
        chatLog.info({ taskId: id }, '中止于租约移交，状态交由接管方推进');
      } else if (isTaskLeaseHolder(id, NODE_ID)) {
        finishTaskRow(id, 'cancelled');
      }
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      if (cursor >= 0) steps[cursor].status = 'failed';
      await persist();
      finishTaskRow(id, 'failed', undefined, msg.slice(0, 500));
      chatLog.error({ taskId: id, type, err: msg.slice(0, 300) }, '长任务执行失败');
    }
  } finally {
    clearInterval(heartbeat);
    releaseTaskLease(id, NODE_ID);
    controllers.delete(id);
  }
}

export function cancelTask(id: string, owner: string): boolean {
  const task = getTaskRow(id, owner);
  if (!task || task.status !== 'running') return false;
  const c = controllers.get(id);
  if (c) {
    c.abort(); // 本进程在执行：直接中止
    return true;
  }
  // 不在本进程（其他节点执行中 / 刚重启还没接管）：落取消标记，执行方心跳轮询后中止
  return requestTaskCancel(id);
}

/** 删除任务记录（含报告产物）：仅限自己的已结束任务，running 不可删（先取消） */
export function deleteTask(id: string, owner: string): boolean {
  const task = getTaskRow(id, owner);
  if (!task || task.status === 'running') return false;
  return deleteTaskRow(id, owner);
}

/**
 * 服务启动时接管中断的任务：扫描 running 且租约过期的任务，
 * 抢到租约的从断点续跑（done 步骤复用落库产物，running/pending 步骤重跑）。
 * 抢不到的说明租约刚被其他节点拿走，跳过。
 */
export async function resumeInterruptedTasks(): Promise<number> {
  const rows = listInterruptedTaskRows();
  let taken = 0;
  for (const row of rows) {
    if (!acquireTaskLease(row.id, NODE_ID, LEASE_SECONDS)) continue;
    const spec = JOBS[row.type];
    if (!spec) {
      finishTaskRow(row.id, 'failed', undefined, '任务类型已下线，无法恢复');
      releaseTaskLease(row.id, NODE_ID);
      continue;
    }
    const steps: TaskStep[] = JSON.parse(row.steps || '[]');
    for (const s of steps) if (s.status === 'running') s.status = 'pending'; // 中断于步骤中间 → 整步重跑
    await updateTaskSteps(row.id, steps);

    const controller = new AbortController();
    controllers.set(row.id, controller);
    taken++;
    chatLog.info({ taskId: row.id, type: row.type, node: NODE_ID }, '接管中断的长任务，从断点续跑');
    void execute(
      row.id, row.type, spec, steps, row.owner,
      JSON.parse(row.params || '{}'), controller, !!row.public_only,
      getTaskArtifacts(row.id),
    );
  }
  return taken;
}

export { getTaskRow as getTask, listTaskRows as listTasks };
