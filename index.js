import path from 'node:path';
import { AGENTS, EFFORTS, STATUSES, AgentHostManager } from './lib/manager.js';
import { AgentHostModelAdapter, MODEL_PROVIDERS } from './lib/model-adapter.js';
import { UsageService, isLoopbackRequest, usageProvider } from './lib/usage.js';

export const name = 'agenthost';
export const inject = ['tools', 'llm'];

const DELEGATE_AGENTS = ['auto', ...AGENTS];

const USAGE_PATH = '/plugins/dsh-agenthost/usage';
const CONTEXT_PATH = '/plugins/dsh-agenthost/context';
const PREWARM_PATH = '/plugins/dsh-agenthost/prewarm';
const MODEL_PROVIDER_IDS = new Set(MODEL_PROVIDERS.map((entry) => entry.id));

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function registerUsageRoute(webCtx, usage) {
  return webCtx.webServer.register({
    kind: 'exact',
    path: USAGE_PATH,
    auth: 'anonymous',
    handler: async (req, res) => {
      if (req.method !== 'GET') {
        res.setHeader?.('allow', 'GET');
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      if (!isLoopbackRequest(req)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' });
        return;
      }
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const providerId = url.searchParams.get('provider') || '';
      if (!usageProvider(providerId)) {
        sendJson(res, 400, { ok: false, error: 'unknown provider' });
        return;
      }
      let port = req.socket?.localPort;
      if (!port) {
        try { port = new URL(`http://${req.headers?.host || ''}`).port; } catch { /* no usable port */ }
      }
      const localHost = String(req.socket?.localAddress || '').includes(':') ? '[::1]' : '127.0.0.1';
      const baseUrl = port ? `http://${localHost}:${port}` : '';
      try {
        const data = await usage.get(providerId, {
          baseUrl,
          force: url.searchParams.get('refresh') === '1',
        });
        sendJson(res, 200, data);
      } catch (error) {
        console.error('[dsh-agenthost] usage lookup failed:', error?.message || error);
        sendJson(res, 500, { ok: false, error: 'usage lookup failed' });
      }
    },
  });
}

function readJsonBody(req, limit = 16384) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy?.();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

function registerModelRoutes(webCtx, adapter) {
  const releases = [];
  releases.push(webCtx.webServer.register({
    kind: 'exact',
    path: CONTEXT_PATH,
    auth: 'anonymous',
    handler: async (req, res) => {
      if (!isLoopbackRequest(req)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' });
        return;
      }
      if (req.method !== 'GET' && req.method !== 'POST') {
        res.setHeader?.('allow', 'GET, POST');
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      try {
        if (req.method === 'GET') {
          const url = new URL(req.url || '/', 'http://127.0.0.1');
          const provider = url.searchParams.get('provider') || '';
          const model = url.searchParams.get('model') || '';
          if (!MODEL_PROVIDER_IDS.has(provider)) {
            sendJson(res, 400, { ok: false, error: 'unknown provider' });
            return;
          }
          const snapshot = url.searchParams.get('probe') === '0'
            ? adapter.peekContext(provider, model)
            : await adapter.getContextInfo(provider, model);
          sendJson(res, 200, snapshot || { ok: false, error: 'unknown provider' });
          return;
        }
        const body = await readJsonBody(req);
        const provider = typeof body?.provider === 'string' ? body.provider : '';
        const model = typeof body?.model === 'string' ? body.model : '';
        if (!MODEL_PROVIDER_IDS.has(provider)) {
          sendJson(res, 400, { ok: false, error: 'unknown provider' });
          return;
        }
        const snapshot = await adapter.setContextPreference(provider, model, body?.contextWindow);
        sendJson(res, 200, snapshot);
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error?.message || String(error) });
      }
    },
  }));
  releases.push(webCtx.webServer.register({
    kind: 'exact',
    path: PREWARM_PATH,
    auth: 'anonymous',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        res.setHeader?.('allow', 'POST');
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      if (!isLoopbackRequest(req)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const provider = typeof body?.provider === 'string' ? body.provider : '';
        if (!MODEL_PROVIDER_IDS.has(provider)) {
          sendJson(res, 400, { ok: false, error: 'unknown provider' });
          return;
        }
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : null;
        const result = await adapter.prewarm(provider, typeof body?.model === 'string' ? body.model : '', sessionId);
        sendJson(res, 200, result || { ok: false });
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error?.message || String(error) });
      }
    },
  }));
  return () => {
    for (const release of releases.reverse()) {
      try { release?.(); } catch { /* already disposed by the runtime */ }
    }
  };
}

function makeTool({ name, description, parameters, execute }) {
  const properties = {};
  const required = [];
  for (const [key, value] of Object.entries(parameters || {})) {
    const { required: isRequired, ...schema } = value;
    properties[key] = schema;
    if (isRequired) required.push(key);
  }
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties,
      ...(required.length ? { required } : {}),
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    execute,
  };
}

export function apply(ctx, config = {}) {
  const manager = new AgentHostManager({
    dataDir: config?.data_dir ? path.resolve(String(config.data_dir)) : undefined,
    config: config || {},
  });
  const usage = new UsageService({ config: config || {} });
  const defineTool = makeTool;

  let modelAdapter = null;
  let releaseAdapter = null;
  let releaseDirectory = null;
  if (ctx.llm && typeof ctx.llm.registerAdapter === 'function') {
    modelAdapter = new AgentHostModelAdapter({
      config: config || {},
      dataDir: manager.dataDir,
      attachments: () => {
        try {
          return typeof ctx.get === 'function' ? ctx.get('attachments') : ctx.attachments;
        } catch {
          return undefined;
        }
      },
      onCatalog: () => {
        try { ctx.emit?.('llm/adapters-updated'); } catch { /* topology refresh is best effort */ }
      },
    });
    const providers = MODEL_PROVIDERS.map((entry) => entry.id);
    releaseAdapter = ctx.llm.registerAdapter(providers, modelAdapter);
    if (typeof ctx.llm.registerConfigurableProviders === 'function') {
      const settingsNs = typeof ctx.fiber?.entry?.options?.id === 'string' && ctx.fiber.entry.options.id
        ? ctx.fiber.entry.options.id
        : 'agenthost';
      releaseDirectory = ctx.llm.registerConfigurableProviders(MODEL_PROVIDERS.map((entry) => ({
        provider: entry.id,
        displayName: entry.displayName,
        settingsNs,
        settingsPath: [],
        declared: false,
      })));
    }
  }

  const delegateTool = defineTool({
    name: 'agenthost_delegate',
    description: '启动一个独立的外部 Agent 线程（豆包 / WorkBuddy / WorkBuddy CN），立即返回 thread_id。适合把独立的编码、调研或文件处理任务委派出去；用 agenthost_check 查看结果，agenthost_message 续聊，agenthost_cancel 取消。默认 full 权限可能修改文件或执行命令；ask 在无交互终端中可能失败。',
    parameters: {
      agent: {
        type: 'string',
        enum: DELEGATE_AGENTS,
        required: true,
        description: 'doubao=豆包；workbuddy=WorkBuddy（国际版）；workbuddy-cn=WorkBuddy CN；auto=优先选已登录且可用的引擎（优先豆包）。',
      },
      prompt: {
        type: 'string',
        required: true,
        description: '完整、自包含的任务说明。',
      },
      cwd: {
        type: 'string',
        description: '工作目录绝对路径；默认当前工作区。',
      },
      model: {
        type: 'string',
        description: '模型 ID，例如豆包 seed-2-2-preview、WorkBuddy hy4.1-flash / deepseek-v4.1-flash；不填用引擎默认。',
      },
      effort: {
        type: 'string',
        enum: EFFORTS,
        description: '推理强度；豆包支持 low/medium/high；WorkBuddy 支持 none..max。不填用默认。',
      },
      permission: {
        type: 'string',
        enum: ['full', 'ask'],
        description: 'full=允许 Agent 自动执行（默认，可改文件/运行命令）；ask=风险操作时询问（无交互终端时可能失败）。',
      },
      timeout_minutes: {
        type: 'number',
        description: '超时分钟数，默认 20，范围 1-120。',
      },
    },
    async execute(args, exec) {
      const thread = manager.delegate(args, exec);
      return { text: manager.formatThreadBrief(thread, '已启动线程') };
    },
  });

  const checkTool = defineTool({
    name: 'agenthost_check',
    description: '查看 agenthost 线程的状态、最终输出或错误；可用 wait_seconds 阻塞等待线程结束（最大 30 秒）。',
    parameters: {
      thread_id: {
        type: 'string',
        required: true,
        description: 'agenthost_delegate 返回的线程 ID。',
      },
      wait_seconds: {
        type: 'number',
        description: '最多等待多少秒（0-30，默认 0）。线程结束后立即返回。',
      },
    },
    async execute(args) {
      return { text: await manager.check(args.thread_id, args.wait_seconds) };
    },
  });

  const messageTool = defineTool({
    name: 'agenthost_message',
    description: '向已存在且当前空闲的 agenthost 线程发送后续消息，通过 ACP loadSession 延续原会话上下文。运行中的线程请先等待或取消。',
    parameters: {
      thread_id: {
        type: 'string',
        required: true,
        description: '目标线程 ID。',
      },
      prompt: {
        type: 'string',
        required: true,
        description: '后续消息。',
      },
      model: {
        type: 'string',
        description: '可选：从本轮起覆盖模型 ID。',
      },
      effort: {
        type: 'string',
        enum: EFFORTS,
        description: '可选：从本轮起覆盖推理强度。',
      },
      permission: {
        type: 'string',
        enum: ['full', 'ask'],
        description: '可选：从本轮起覆盖权限模式。',
      },
      timeout_minutes: {
        type: 'number',
        description: '可选：从本轮起覆盖超时分钟数。',
      },
    },
    async execute(args) {
      const thread = manager.message(args);
      return { text: manager.formatThreadBrief(thread, '已续发消息到线程') };
    },
  });

  const listTool = defineTool({
    name: 'agenthost_list',
    description: '列出 agenthost 线程（按最近更新排序），可按状态或 Agent 过滤。',
    parameters: {
      status: {
        type: 'string',
        enum: STATUSES,
        description: '可选：只列出某个状态。',
      },
      agent: {
        type: 'string',
        enum: AGENTS,
        description: '可选：只列出某个 Agent。',
      },
      limit: {
        type: 'number',
        description: '最多返回多少条，默认 20，最大 50。',
      },
    },
    async execute(args) {
      return { text: manager.list(args) };
    },
  });

  const cancelTool = defineTool({
    name: 'agenthost_cancel',
    description: '取消一个正在运行的 agenthost 线程（先 ACP cancel，超时后终止子进程树），并保留其会话 ID 供之后续聊。',
    parameters: {
      thread_id: {
        type: 'string',
        required: true,
        description: '要取消的线程 ID。',
      },
    },
    async execute(args) {
      return { text: await manager.cancel(args.thread_id) };
    },
  });

  const enginesTool = defineTool({
    name: 'agenthost_engines',
    description: '查看豆包、WorkBuddy、WorkBuddy CN 三个引擎是否可用、登录状态和提示。只检查本机安装与凭据文件，不发起模型请求、不启动 CodexHost。',
    parameters: {},
    async execute() {
      return { text: manager.engines() };
    },
  });

  for (const tool of [delegateTool, checkTool, messageTool, listTool, cancelTool, enginesTool]) {
    ctx.tools.register(tool);
  }

  let releaseUsageRoute = null;
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['webServer'], (webCtx) => {
        const register = () => {
          const releaseUsage = registerUsageRoute(webCtx, usage);
          const releaseModels = modelAdapter ? registerModelRoutes(webCtx, modelAdapter) : null;
          return () => {
            try { releaseModels?.(); } catch { /* already disposed */ }
            try { releaseUsage?.(); } catch { /* already disposed */ }
          };
        };
        if (typeof webCtx.effect === 'function') {
          webCtx.effect(register, 'dsh-agenthost: usage, context and prewarm routes');
        } else {
          try {
            releaseUsageRoute = register();
          } catch (error) {
            console.error('[dsh-agenthost] usage route failed to register:', error?.message || error);
          }
        }
      });
    } catch (error) {
      console.error('[dsh-agenthost] webServer injection failed:', error?.message || error);
    }
  }

  const cleanup = () => {
    manager.dispose();
    modelAdapter?.dispose();
    try { releaseUsageRoute?.(); } catch { /* already disposed by the runtime */ }
    try { releaseDirectory?.(); } catch { /* already disposed by the runtime */ }
    try { releaseAdapter?.(); } catch { /* already disposed by the runtime */ }
  };
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => cleanup);
  } else if (typeof ctx.on === 'function') {
    ctx.on('dispose', cleanup);
  }
}
