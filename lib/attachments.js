import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_ATTACHMENT_LIMITS = Object.freeze({
  maxBytes: 10 * 1024 * 1024,
  maxCount: 10,
  maxTotalBytes: 20 * 1024 * 1024,
});

export const IMAGE_UNAVAILABLE_PLACEHOLDER = '[image attached, but this AgentHost session cannot view images. Do not search for the file or guess its contents; tell the user you cannot see the image and ask for a text description or pasted text.]';

export function fileUnavailablePlaceholder(name) {
  return `[file attached${name ? `: ${name}` : ''}, but its contents are not included. Do not search for it; ask the user to paste the relevant content.]`;
}

const MIME_BY_EXTENSION = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.jsonl': 'application/json',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.jsx': 'text/javascript',
  '.ts': 'text/plain',
  '.tsx': 'text/plain',
  '.py': 'text/plain',
  '.java': 'text/plain',
  '.c': 'text/plain',
  '.h': 'text/plain',
  '.cpp': 'text/plain',
  '.hpp': 'text/plain',
  '.cs': 'text/plain',
  '.go': 'text/plain',
  '.rs': 'text/plain',
  '.rb': 'text/plain',
  '.php': 'text/plain',
  '.sh': 'text/plain',
  '.bash': 'text/plain',
  '.bat': 'text/plain',
  '.ps1': 'text/plain',
  '.sql': 'text/plain',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.ini': 'text/plain',
  '.log': 'text/plain',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const TEXT_MIME_TYPES = new Set([
  'application/json',
  'application/xml',
  'application/yaml',
  'application/toml',
  'application/javascript',
  'image/svg+xml',
]);

const DSH_FILE_HANDLE_READABLE = /^\[File ("(?:[^"\\]|\\.)*") \((\d+) bytes, sha256:([a-f0-9]{8})\): verbatim read-only copy saved at ("(?:[^"\\]|\\.)*")\. Read that path with your file tools when its contents are needed; copy it to a writable location before modifying it\. When delegating file work, include this saved path in the delegation prompt; only subagents sharing this execution environment can read it\.\]$/s;
const DSH_FILE_HANDLE_UNREADABLE = /^\[File ("(?:[^"\\]|\\.)*") \((\d+) bytes, sha256:([a-f0-9]{8})\) was uploaded, but the current execution environment cannot access a readable path\. Report that limitation if its contents are needed; do not claim to have read it\.\]$/s;

function abortError() {
  const error = new Error('agenthost: 请求已取消。');
  error.name = 'AbortError';
  return error;
}

function limitValue(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

export function resolveAttachmentLimits(config = {}) {
  return {
    maxBytes: limitValue(config?.attachment_max_bytes, DEFAULT_ATTACHMENT_LIMITS.maxBytes),
    maxCount: limitValue(config?.attachment_max_count, DEFAULT_ATTACHMENT_LIMITS.maxCount),
    maxTotalBytes: limitValue(config?.attachment_max_total_bytes, DEFAULT_ATTACHMENT_LIMITS.maxTotalBytes),
  };
}

export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return 'unknown size';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
  return `${(value / (1024 * 1024)).toFixed(value < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function safeName(name, fallback) {
  const leaf = String(name || '').split(/[\\/]/).pop() || fallback;
  const cleaned = leaf.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 255);
  return cleaned || fallback;
}

function mimeTypeOf(name) {
  return MIME_BY_EXTENSION[path.extname(name).toLowerCase()] || 'application/octet-stream';
}

/**
 * DSH projects file blocks to this deterministic handle before every adapter
 * sees the request. Recognize the exact handle shape so we can restore the
 * attachment content without exposing the host path. The handle text itself
 * is never trusted for file access: conversion additionally verifies the
 * content-addressed store layout and SHA-256 digest.
 */
export function parseDshFileHandle(text) {
  if (typeof text !== 'string') return null;
  const value = text.trim();
  let match = DSH_FILE_HANDLE_READABLE.exec(value);
  if (match) {
    try {
      const name = JSON.parse(match[1]);
      const filePath = JSON.parse(match[4]);
      const bytes = Number(match[2]);
      if (typeof name !== 'string' || !name || typeof filePath !== 'string' || !Number.isFinite(bytes)) return null;
      return { name, bytes, digest: match[3], filePath };
    } catch {
      return null;
    }
  }
  match = DSH_FILE_HANDLE_UNREADABLE.exec(value);
  if (!match) return null;
  try {
    const name = JSON.parse(match[1]);
    const bytes = Number(match[2]);
    if (typeof name !== 'string' || !name || !Number.isFinite(bytes)) return null;
    return { name, bytes, digest: match[3], filePath: null };
  } catch {
    return null;
  }
}

export function hasAttachmentInput(content) {
  if (!Array.isArray(content)) return false;
  return content.some((block) => isAttachmentBlock(block)
    || (block?.type === 'text' && typeof block.text === 'string' && parseDshFileHandle(block.text) !== null));
}

export function dshFileHandleHistoryText(handle) {
  return `[历史消息中的文件附件 "${safeName(handle.name, 'file')}"（${formatBytes(handle.bytes)}），此处不重放文件内容。]`;
}

export function isAttachmentBlock(block) {
  return (block?.type === 'image' || block?.type === 'file')
    && block.attachment !== null
    && typeof block.attachment === 'object';
}

function validateRef(ref, kind, name) {
  const attachmentId = ref?.attachmentId;
  const bytes = Number(ref?.bytes);
  if (typeof attachmentId !== 'string' || !attachmentId || !Number.isFinite(bytes) || bytes < 0) {
    throw new Error(`agenthost: ${kind === 'image' ? '图片' : '文件'}附件 "${name}" 的引用无效，无法发送。`);
  }
  if (kind === 'image' && !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(ref?.mediaType)) {
    throw new Error(`agenthost: 图片附件 "${name}" 的格式不受支持（${ref?.mediaType || 'unknown'}）。`);
  }
  return { attachmentId, bytes };
}

export function planAttachments(content, limits = DEFAULT_ATTACHMENT_LIMITS) {
  const resolvedLimits = { ...DEFAULT_ATTACHMENT_LIMITS, ...(limits || {}) };
  const items = [];
  let totalBytes = 0;
  if (!Array.isArray(content)) return { items, count: 0, totalBytes: 0 };
  const add = (item) => {
    if (item.bytes > resolvedLimits.maxBytes) {
      throw new Error(`agenthost: 附件 "${item.name}" 大小 ${formatBytes(item.bytes)}，超过单文件上限 ${formatBytes(resolvedLimits.maxBytes)}。请压缩或拆分后重试。`);
    }
    totalBytes += item.bytes;
    items.push(item);
    if (items.length > resolvedLimits.maxCount) {
      throw new Error(`agenthost: 单轮附件数量 ${items.length} 个，超过上限 ${resolvedLimits.maxCount} 个。请减少附件后重试。`);
    }
    if (totalBytes > resolvedLimits.maxTotalBytes) {
      throw new Error(`agenthost: 单轮附件总大小 ${formatBytes(totalBytes)}，超过上限 ${formatBytes(resolvedLimits.maxTotalBytes)}。请减少附件后重试。`);
    }
  };
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      const handle = parseDshFileHandle(block.text);
      if (!handle) continue;
      const name = safeName(handle.name, 'file');
      add({ block, kind: 'file-handle', name, handle, bytes: handle.bytes, mimeType: mimeTypeOf(name) });
      continue;
    }
    if (!isAttachmentBlock(block)) continue;
    if (block.type === 'image' && block.offloaded === true) continue;
    const fallback = block.type === 'image' ? 'image' : 'file';
    const name = safeName(block.attachment?.name, fallback);
    const kind = block.type;
    const ref = validateRef(block.attachment, kind, name);
    add({ block, kind, name, ref, bytes: ref.bytes, mimeType: kind === 'image' ? block.attachment.mediaType : mimeTypeOf(name) });
  }
  return { items, count: items.length, totalBytes };
}

function isTextual(mimeType) {
  return mimeType.startsWith('text/') || TEXT_MIME_TYPES.has(mimeType);
}

function decodeText(data, mimeType) {
  if (!isTextual(mimeType)) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    return text.includes('\u0000') ? null : text;
  } catch {
    return null;
  }
}

function unsupportedImageText(item) {
  return `[图片 "${item.name}"（${item.mimeType}，${formatBytes(item.bytes)}）已附加，但当前引擎不支持图片输入。请不要猜测图片内容；告诉用户当前引擎无法读取图片，并请用户改用支持图片的模型或粘贴文字描述。]`;
}

function unsupportedFileText(item) {
  return `[文件 "${item.name}"（${item.mimeType}，${formatBytes(item.bytes)}）已附加，但当前引擎不支持内嵌文件内容。请不要猜测文件内容；告诉用户当前引擎无法读取该文件，并请用户改用支持文件的模型或粘贴相关内容。]`;
}

function handleUnavailableText(item) {
  return `[文件 "${item.name}"（${item.mimeType}，${formatBytes(item.bytes)}）已附加，但插件无法读取或验证该附件，内容未发送。请不要猜测文件内容；告诉用户附件无法读取。]`;
}

function resourceFromData(uri, data, mimeType) {
  const text = decodeText(data, mimeType);
  return text === null
    ? { uri, mimeType, blob: data.toString('base64') }
    : { uri, mimeType, text };
}

async function readBoundedFile(attachments, ref, item, limits, totalBytes, signal) {
  if (typeof attachments?.readFileStream !== 'function') {
    throw new Error('agenthost: 当前环境无法读取文件附件（附件服务不支持文件读取）。');
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of attachments.readFileStream(ref, signal)) {
      if (signal?.aborted) {
        const error = new Error('agenthost: 请求已取消。');
        error.name = 'AbortError';
        throw error;
      }
      const buffer = Buffer.from(chunk);
      size += buffer.length;
      if (size > limits.maxBytes) {
        throw new Error(`agenthost: 附件 "${item.name}" 大小超过单文件上限 ${formatBytes(limits.maxBytes)}。请压缩或拆分后重试。`);
      }
      if (totalBytes - item.bytes + size > limits.maxTotalBytes) {
        throw new Error(`agenthost: 单轮附件总大小超过上限 ${formatBytes(limits.maxTotalBytes)}。请减少附件后重试。`);
      }
      chunks.push(buffer);
    }
  } catch (error) {
    if (error?.name === 'AbortError' || signal?.aborted) throw error;
    if (String(error?.message || '').startsWith('agenthost:')) throw error;
    throw new Error(`agenthost: 读取文件附件 "${item.name}" 失败，附件可能已损坏或不可用。`);
  }
  return Buffer.concat(chunks, size);
}

async function convertImage(item, context, totalBytes) {
  const { attachments, promptCapabilities, limits, signal } = context;
  if (promptCapabilities?.image !== true) return unsupportedImageText(item);
  if (signal?.aborted) throw abortError();
  if (typeof attachments?.readImage !== 'function') {
    throw new Error('agenthost: 当前环境无法读取图片附件（附件服务不可用）。');
  }
  let stored;
  try {
    stored = await attachments.readImage(item.ref, signal);
  } catch (error) {
    if (error?.name === 'AbortError' || signal?.aborted) throw error;
    throw new Error(`agenthost: 读取图片附件 "${item.name}" 失败，附件可能已损坏或不可用。`);
  }
  if (signal?.aborted) throw abortError();
  const data = Buffer.from(stored?.data || []);
  if (!data.length) throw new Error(`agenthost: 图片附件 "${item.name}" 没有可发送的数据。`);
  if (data.length > limits.maxBytes) {
    throw new Error(`agenthost: 图片附件 "${item.name}" 大小 ${formatBytes(data.length)}，超过单文件上限 ${formatBytes(limits.maxBytes)}。请压缩后重试。`);
  }
  if (totalBytes - item.bytes + data.length > limits.maxTotalBytes) {
    throw new Error(`agenthost: 单轮附件总大小超过上限 ${formatBytes(limits.maxTotalBytes)}。请减少附件后重试。`);
  }
  return {
    type: 'image',
    mimeType: item.mimeType,
    data: data.toString('base64'),
  };
}

async function convertFile(item, context, totalBytes) {
  const { attachments, promptCapabilities, limits, signal } = context;
  if (promptCapabilities?.embeddedContext !== true) return unsupportedFileText(item);
  if (signal?.aborted) throw abortError();
  const data = await readBoundedFile(attachments, item.ref, item, limits, totalBytes, signal);
  const uri = `urn:agenthost:attachment:${encodeURIComponent(item.ref.attachmentId)}`;
  return { type: 'resource', resource: resourceFromData(uri, data, item.mimeType) };
}

async function readVerifiedHandleFile(item, limits, totalBytes, signal) {
  const handle = item.handle;
  if (!handle?.filePath || !path.isAbsolute(handle.filePath)) return null;
  const normalized = path.normalize(handle.filePath);
  const segments = normalized.split(path.sep);
  if (segments.length < 6) return null;
  const name = segments[segments.length - 1];
  const hashDir = segments[segments.length - 2];
  const prefix = segments[segments.length - 3];
  const filesDir = segments[segments.length - 4];
  const versionDir = segments[segments.length - 5];
  const attachmentsDir = segments[segments.length - 6];
  if (name !== item.name) return null;
  if (filesDir.toLowerCase() !== 'files' || versionDir.toLowerCase() !== 'v1' || attachmentsDir.toLowerCase() !== 'attachments') return null;
  if (!/^[a-f0-9]{64}$/.test(hashDir) || prefix !== hashDir.slice(0, 2) || handle.digest !== hashDir.slice(0, 8)) return null;

  let stat;
  try {
    stat = await fs.stat(normalized);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size !== handle.bytes) return null;
  if (stat.size > limits.maxBytes) {
    throw new Error(`agenthost: 附件 "${item.name}" 大小 ${formatBytes(stat.size)}，超过单文件上限 ${formatBytes(limits.maxBytes)}。请压缩或拆分后重试。`);
  }
  if (totalBytes - item.bytes + stat.size > limits.maxTotalBytes) {
    throw new Error(`agenthost: 单轮附件总大小超过上限 ${formatBytes(limits.maxTotalBytes)}。请减少附件后重试。`);
  }

  let data;
  try {
    data = await fs.readFile(normalized, signal ? { signal } : undefined);
  } catch (error) {
    if (error?.name === 'AbortError' || signal?.aborted) throw abortError();
    return null;
  }
  if (signal?.aborted) throw abortError();
  if (data.length !== handle.bytes) return null;
  const hash = crypto.createHash('sha256').update(data).digest('hex');
  if (hash !== hashDir || hash.slice(0, 8) !== handle.digest) return null;
  return data;
}

async function convertFileHandle(item, context, totalBytes) {
  const { promptCapabilities, limits, signal } = context;
  if (signal?.aborted) throw abortError();
  if (promptCapabilities?.embeddedContext !== true) return unsupportedFileText(item);
  const data = await readVerifiedHandleFile(item, limits, totalBytes, signal);
  if (!data) return handleUnavailableText(item);
  const uri = `urn:agenthost:attachment:${encodeURIComponent(item.handle.digest)}`;
  return { type: 'resource', resource: resourceFromData(uri, data, item.mimeType) };
}

function pushText(parts, text) {
  if (!text) return;
  const last = parts[parts.length - 1];
  if (last?.type === 'text') last.text += `\n${text}`;
  else parts.push({ type: 'text', text });
}

/**
 * Convert the current user message into ACP prompt blocks. Text-only callers
 * bypass this and keep the exact legacy single-text-block prompt.
 */
export async function convertContentWithAttachments(content, { attachments, capabilities, limits, signal } = {}) {
  if (!Array.isArray(content)) return [];
  const resolvedLimits = { ...DEFAULT_ATTACHMENT_LIMITS, ...(limits || {}) };
  const plan = planAttachments(content, resolvedLimits);
  const promptCapabilities = capabilities?.promptCapabilities || capabilities || {};
  const context = { attachments, promptCapabilities, limits: resolvedLimits, signal };
  const parts = [];
  let itemIndex = 0;
  for (const block of content) {
    if (signal?.aborted) throw abortError();
    if (block?.type === 'text') {
      if (typeof block.text === 'string') {
        const handle = parseDshFileHandle(block.text);
        if (!handle) {
          pushText(parts, block.text);
          continue;
        }
        const item = plan.items[itemIndex++];
        if (item?.kind !== 'file-handle') {
          pushText(parts, dshFileHandleHistoryText(handle));
          continue;
        }
        const converted = await convertFileHandle(item, context, plan.totalBytes);
        if (typeof converted === 'string') pushText(parts, converted);
        else parts.push(converted);
      }
      continue;
    }
    if (!isAttachmentBlock(block)) {
      if (block?.type === 'image') pushText(parts, IMAGE_UNAVAILABLE_PLACEHOLDER);
      else if (block?.type === 'file') pushText(parts, fileUnavailablePlaceholder(block?.attachment?.name));
      continue;
    }
    if (block.type === 'image' && block.offloaded === true) {
      pushText(parts, IMAGE_UNAVAILABLE_PLACEHOLDER);
      continue;
    }
    const item = plan.items[itemIndex++];
    if (!item) continue;
    if (item.kind === 'image') {
      const converted = await convertImage(item, context, plan.totalBytes);
      if (typeof converted === 'string') pushText(parts, converted);
      else parts.push(converted);
    } else {
      const converted = await convertFile(item, context, plan.totalBytes);
      if (typeof converted === 'string') pushText(parts, converted);
      else parts.push(converted);
    }
  }
  return parts;
}
