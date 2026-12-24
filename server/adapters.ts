import { spawn } from 'node:child_process';
import type { Employee, ModelConfig, Task } from '../shared/types.js';
import type { AdapterCommand, AppConfig } from './config.js';

export interface RunResult {
  ok: boolean;
  output: string;
  error: string | null;
}

/**
 * Expand a command template. Placeholders: {prompt}, {model}, {cwd}, {employee}.
 * An empty {model} drops its argument and a preceding flag (so `--model {model}`
 * disappears cleanly when the CLI should use its own default).
 */
export function buildCommand(
  template: AdapterCommand,
  vars: { prompt: string; model: string; cwd: string; employee: string },
): { command: string; args: string[] } {
  const args: string[] = [];
  for (const raw of template.args) {
    if (raw === '{model}' && !vars.model) {
      if (args.length > 0 && args[args.length - 1].startsWith('-')) args.pop();
      continue;
    }
    args.push(
      raw
        .replaceAll('{prompt}', vars.prompt)
        .replaceAll('{model}', vars.model)
        .replaceAll('{cwd}', vars.cwd)
        .replaceAll('{employee}', vars.employee),
    );
  }
  return { command: template.command, args };
}

function runCli(
  template: AdapterCommand,
  vars: { prompt: string; model: string; cwd: string; employee: string },
): Promise<RunResult> {
  const { command, args } = buildCommand(template, vars);
  return new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (r: RunResult) => {
      if (!settled) {
        settled = true;
        resolvePromise(r);
      }
    };
    let child;
    try {
      child = spawn(command, args, { cwd: vars.cwd, shell: false, env: process.env });
    } catch (err) {
      finish({ ok: false, output: '', error: `無法啟動 ${command}：${String(err)}` });
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish({ ok: false, output: stdout, error: `${command} 執行逾時（${template.timeoutMs}ms）` });
    }, template.timeoutMs);
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      finish({ ok: false, output: stdout, error: `無法啟動 ${command}（有安裝並登入嗎？）：${err.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        finish({ ok: true, output: stdout.trim() || stderr.trim(), error: null });
      } else {
        finish({ ok: false, output: stdout.trim(), error: `${command} 結束碼 ${code}：${stderr.trim().slice(0, 500)}` });
      }
    });
  });
}

async function runOpenAiCompatible(model: ModelConfig, prompt: string): Promise<RunResult> {
  if (!model.endpoint) {
    return { ok: false, output: '', error: `model「${model.name}」尚未設定 endpoint（在本機設定，不要 commit）` };
  }
  if (!model.model) {
    return { ok: false, output: '', error: `model「${model.name}」尚未設定 model 名稱` };
  }
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (model.apiKeyEnv) {
    const key = process.env[model.apiKeyEnv];
    if (key) headers.authorization = `Bearer ${key}`;
  }
  try {
    const res = await fetch(`${model.endpoint.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: model.model,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(600_000),
    });
    if (!res.ok) {
      return { ok: false, output: '', error: `endpoint 回應 ${res.status}：${(await res.text()).slice(0, 300)}` };
    }
    const data = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const content = data.choices?.[0]?.message?.content ?? '';
    return { ok: true, output: content, error: null };
  } catch (err) {
    return { ok: false, output: '', error: `呼叫 endpoint 失敗：${String(err)}` };
  }
}

async function runMock(employee: Employee, task: Task): Promise<RunResult> {
  await new Promise((r) => setTimeout(r, 1200));
  return {
    ok: true,
    output: `【Mock】${employee.name} 已完成「${task.title}」。這是示範 adapter 的假回報；把員工的 model 換成真的 runtime 後，這裡會是真實產出。`,
    error: null,
  };
}

export async function runAdapter(
  config: AppConfig,
  model: ModelConfig,
  employee: Employee,
  task: Task,
  cwd: string,
): Promise<RunResult> {
  const prompt = `你是 ${employee.name}（${employee.title}）。任務：${task.title}\n\n${task.prompt}`;
  if (model.adapter === 'mock') return runMock(employee, task);
  if (model.adapter === 'openai-compatible') return runOpenAiCompatible(model, prompt);
  const template = config.adapters[model.adapter];
  if (!template || !template.command) {
    return { ok: false, output: '', error: `adapter ${model.adapter} 尚未設定指令（config.local.json）` };
  }
  return runCli(template, { prompt, model: model.model, cwd, employee: employee.name });
}
