window.__ModuleLoader__.load({
  id: 'dsh-agenthost',
  factory(require) {
    const React = require('react');
    const ReactDOMClient = require('react-dom/client');
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback } = React;

    const NS = 'agenthost';
    const USAGE_URL = '/plugins/dsh-agenthost/usage';
    const CONTEXT_URL = '/plugins/dsh-agenthost/context';
    const PREWARM_URL = '/plugins/dsh-agenthost/prewarm';
    const PROVIDERS = [
      { id: 'agenthost-workbuddy', labelKey: 'provider.workbuddy', shortKey: 'provider.short.workbuddy', readoutKey: 'readout.workbuddy', accent: '#4f7cff' },
      { id: 'agenthost-workbuddy-cn', labelKey: 'provider.workbuddyCn', shortKey: 'provider.short.workbuddyCn', readoutKey: 'readout.workbuddyCn', accent: '#f08a3c' },
      { id: 'agenthost-doubao', labelKey: 'provider.doubao', shortKey: 'provider.short.doubao', readoutKey: 'readout.doubao', accent: '#2fb89b' },
    ];
    const I18nContext = React.createContext((key) => key);
    const usageListeners = new Map();

    function publishUsage(providerId, data) {
      const listeners = usageListeners.get(providerId);
      if (!listeners) return;
      for (const listener of Array.from(listeners)) {
        try { listener(data); } catch { /* one stale listener must not block others */ }
      }
    }

    function subscribeUsage(providerId, listener) {
      let listeners = usageListeners.get(providerId);
      if (!listeners) {
        listeners = new Set();
        usageListeners.set(providerId, listeners);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) usageListeners.delete(providerId);
      };
    }

    function useLocale(props) {
      const contextT = React.useContext(I18nContext);
      return props.t || contextT;
    }

    // ModelSelect resolves the session's effective model (including the catalog
    // default) in this same store. Reading only modelSelection.next/lastUsed
    // misses fresh sessions that inherit an AgentHost model as their default.
    function useModelDirectory(directory) {
      const subscribe = useCallback((callback) => (
        directory && typeof directory.subscribe === 'function'
          ? directory.subscribe(callback)
          : () => {}
      ), [directory]);
      const getSnapshot = useCallback(() => (
        directory && typeof directory.getSnapshot === 'function'
          ? directory.getSnapshot()
          : null
      ), [directory]);
      return React.useSyncExternalStore(subscribe, getSnapshot);
    }

    function useEffectiveSelection(directory, props) {
      const snapshot = useModelDirectory(directory);
      const selection = props.useProjection('modelSelection');
      if (snapshot && snapshot.current) return snapshot.current;
      return selection?.next ?? selection?.lastUsed ?? null;
    }

    function useBackdropDismiss(onClose) {
      const downOnBackdrop = useRef(false);
      return {
        onMouseDown: (event) => {
          downOnBackdrop.current = event.target === event.currentTarget;
        },
        onClick: (event) => {
          if (!downOnBackdrop.current) return;
          downOnBackdrop.current = false;
          if (event.target === event.currentTarget) onClose();
        },
      };
    }

    const LOCALE = {
      zh: {
        'option.label': '账户与倍率',
        'option.hint': '查看积分余额和模型倍率',
        'option.current': '当前 {name}',
        'context.option.label': '上下文大小',
        'context.option.hint': '调整模型可用的上下文窗口',
        'context.option.hintPick': '选择 AgentHost 模型后可调整',
        'context.option.hintUnsupported': '豆包引擎未提供上下文选项，使用默认 128K',
        'context.option.adjustable': '可调',
        'context.option.current': '当前 {value}',
        'context.ariaOpen': '打开上下文大小设置，当前 {value}',
        'context.dialog.title': '上下文大小',
        'context.dialog.subtitle': '{provider} · {model}',
        'context.loading': '正在读取可用上下文大小…',
        'context.error': '读取失败，请稍后重试。',
        'context.saveError': '保存失败：{message}',
        'context.unsupported': '当前模型没有提供上下文大小选项。',
        'context.unsupportedDoubao': '豆包 AgentHost 未提供上下文大小选项，使用默认 128K。',
        'context.default': '跟随引擎默认',
        'context.defaultHint': '使用引擎当前默认值（{value}）',
        'context.tokens': '{value} tokens',
        'context.current': '当前',
        'context.note': '修改后从下一轮对话生效；DSH 的上下文占用与压缩阈值会按新大小计算。',
        'context.preferenceIgnored': '已保存的偏好不适用于当前模型，当前使用引擎默认。',
        'pane.title': '账户、积分与倍率',
        'dialog.title': '账户、积分与倍率',
        'dialog.subtitle': 'WorkBuddy Global · WorkBuddy CN · 豆包',
        'tabs.label': '选择服务',
        'provider.workbuddy': 'WorkBuddy Global',
        'provider.workbuddyCn': 'WorkBuddy CN',
        'provider.doubao': '豆包',
        'provider.short.workbuddy': 'Global',
        'provider.short.workbuddyCn': 'CN',
        'provider.short.doubao': '豆包',
        'readout.workbuddy': 'WB Global',
        'readout.workbuddyCn': 'WB CN',
        'readout.doubao': '豆包',
        'readout.signedIn': '已登录',
        'readout.aria': '打开账户与积分：{name}，{value}',
        'action.refresh': '刷新',
        'action.retry': '重试',
        'action.close': '关闭',
        'aria.open': '打开账户、积分与倍率',
        'aria.refresh': '刷新 {name}',
        'aria.credits': '{name} 积分余额 {value}',
        'state.loading': '正在读取…',
        'state.refreshFailed': '刷新失败，显示上次数据。',
        'state.requestFailed': '读取失败，请稍后重试。',
        'state.accountsEmpty': '未登录或暂无可用账号。',
        'state.unavailable.connector': '未检测到 WorkBuddy 连接器。请安装并登录 dsh-connect-workbuddy。',
        'state.unavailable.cli': '未检测到豆包 CLI。',
        'state.unavailable.signin': '豆包 CLI 尚未登录。',
        'state.unavailable.generic': '暂时无法读取该服务。',
        'section.accounts': '账号与积分',
        'section.models': '模型倍率',
        'badge.current': '当前使用',
        'credits.unit': '积分',
        'credits.missing': '未提供',
        'credits.expiring': '即将过期 {amount}',
        'credits.expiresAt': '{date} 到期',
        'notice.creditsUnavailable': '积分明细暂时不可用。',
        'doubao.account': '豆包账号',
        'doubao.maskedId': '用户 ID {id}',
        'doubao.noCredits': '豆包 CLI 只提供登录状态，未提供积分余额接口。',
        'doubao.noRates': '豆包 CLI 未提供模型倍率，因此不显示倍率。',
        'models.empty': '该服务未返回模型倍率。',
        'models.base': '原价 {value}',
        'footer.local': '数据仅从本机服务读取，不发送到外部。',
        'footer.cached': '结果最多缓存 30 秒。',
      },
      en: {
        'option.label': 'Accounts & rates',
        'option.hint': 'View credit balances and model rates',
        'option.current': 'Current: {name}',
        'context.option.label': 'Context size',
        'context.option.hint': 'Choose the context window available to the model',
        'context.option.hintPick': 'Select an AgentHost model to adjust',
        'context.option.hintUnsupported': 'Doubao exposes no context option; using the 128K default',
        'context.option.adjustable': 'Adjust',
        'context.option.current': 'Current {value}',
        'context.ariaOpen': 'Open context size settings; current {value}',
        'context.dialog.title': 'Context size',
        'context.dialog.subtitle': '{provider} · {model}',
        'context.loading': 'Reading available context sizes…',
        'context.error': 'Could not read this setting. Try again shortly.',
        'context.saveError': 'Could not save: {message}',
        'context.unsupported': 'This model exposes no context size options.',
        'context.unsupportedDoubao': 'Doubao AgentHost exposes no context size options; the 128K default stays in effect.',
        'context.default': 'Use engine default',
        'context.defaultHint': 'Keep the engine default ({value})',
        'context.tokens': '{value} tokens',
        'context.current': 'Current',
        'context.note': 'Takes effect on the next turn. DSH context usage and compaction thresholds use the new size.',
        'context.preferenceIgnored': 'The saved preference is not supported by this model; the engine default is in use.',
        'pane.title': 'Accounts, credits & rates',
        'dialog.title': 'Accounts, credits & rates',
        'dialog.subtitle': 'WorkBuddy Global · WorkBuddy CN · Doubao',
        'tabs.label': 'Choose a service',
        'provider.workbuddy': 'WorkBuddy Global',
        'provider.workbuddyCn': 'WorkBuddy CN',
        'provider.doubao': 'Doubao',
        'provider.short.workbuddy': 'Global',
        'provider.short.workbuddyCn': 'CN',
        'provider.short.doubao': 'Doubao',
        'readout.workbuddy': 'WB Global',
        'readout.workbuddyCn': 'WB CN',
        'readout.doubao': 'Doubao',
        'readout.signedIn': 'Signed in',
        'readout.aria': 'Open accounts and credits: {name}, {value}',
        'action.refresh': 'Refresh',
        'action.retry': 'Retry',
        'action.close': 'Close',
        'aria.open': 'Open accounts, credits and rates',
        'aria.refresh': 'Refresh {name}',
        'aria.credits': '{name} credit balance {value}',
        'state.loading': 'Loading…',
        'state.refreshFailed': 'Refresh failed; showing the last result.',
        'state.requestFailed': 'Could not read this service. Try again shortly.',
        'state.accountsEmpty': 'Not signed in or no account available.',
        'state.unavailable.connector': 'WorkBuddy connector not found. Install and sign in to dsh-connect-workbuddy.',
        'state.unavailable.cli': 'Doubao CLI not found.',
        'state.unavailable.signin': 'Doubao CLI is not signed in.',
        'state.unavailable.generic': 'This service is unavailable right now.',
        'section.accounts': 'Accounts & credits',
        'section.models': 'Model rates',
        'badge.current': 'In use',
        'credits.unit': 'credits',
        'credits.missing': 'Not provided',
        'credits.expiring': 'Expiring soon: {amount}',
        'credits.expiresAt': 'Expires {date}',
        'notice.creditsUnavailable': 'Credit details are temporarily unavailable.',
        'doubao.account': 'Doubao account',
        'doubao.maskedId': 'User ID {id}',
        'doubao.noCredits': 'The Doubao CLI reports sign-in state only; it exposes no credits API.',
        'doubao.noRates': 'The Doubao CLI exposes no model rates, so none are shown.',
        'models.empty': 'This service returned no model rates.',
        'models.base': 'Base {value}',
        'footer.local': 'Read from local services only; nothing leaves this machine.',
        'footer.cached': 'Results are cached for up to 30 seconds.',
      },
    };

    const CSS = `
.ah-usage-root, .ah-usage-backdrop {
  --ah-ink: var(--dsw-alias-label-primary, #eef0f4);
  --ah-ink-2: var(--dsw-alias-label-secondary, #b7bcc8);
  --ah-ink-3: var(--dsw-alias-label-tertiary, #8c93a3);
  --ah-line: var(--dsw-alias-border-l1, rgba(255,255,255,.10));
  --ah-line-2: var(--dsw-alias-border-l2, rgba(255,255,255,.16));
  --ah-hover: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.08));
  --ah-brand: var(--dsw-alias-brand-primary, #6b9cff);
  --ah-panel: var(--dsw-alias-bg-layer-2, #23252c);
  --ah-panel-3: var(--dsw-alias-bg-layer-3, #2c2f38);
  --ah-focus: var(--dsw-alias-brand-primary, #6b9cff);
}
.ah-usage-root { color: var(--ah-ink); font-size: 12px; line-height: 1.45; }
.ah-usage-root *, .ah-usage-backdrop * { box-sizing: border-box; }
.ah-usage-root button, .ah-usage-backdrop button { font: inherit; }
.ah-usage-root button:focus-visible, .ah-usage-backdrop button:focus-visible {
  outline: 2px solid var(--ah-focus); outline-offset: 2px;
}
.ah-usage-option {
  width: 100%; display: flex; align-items: center; gap: 8px;
  padding: 8px 10px; border: 0; border-radius: 8px;
  background: transparent; color: var(--ah-ink); text-align: left; cursor: pointer;
}
.ah-usage-option:hover:not(:disabled) { background: var(--ah-hover); }
.ah-usage-option:disabled { opacity: .5; cursor: default; }
.ah-usage-option-icon {
  flex: none; width: 24px; height: 24px; display: grid; place-items: center;
  border-radius: 7px; background: var(--ah-hover); color: var(--ah-brand);
}
.ah-usage-option-text { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 1px; }
.ah-usage-option-label { font-size: 12.5px; font-weight: 500; color: var(--ah-ink); }
.ah-usage-option-hint { font-size: 11px; color: var(--ah-ink-3); }
.ah-usage-option-current {
  flex: none; max-width: 92px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 10.5px; color: var(--ah-ink-3);
}
.ah-usage-trigger {
  display: inline-flex; align-items: center; align-self: stretch; height: 24px; padding: 0 6px;
  border: 0; border-radius: 6px; background: transparent; color: var(--ah-ink-3);
  font-size: 12px; line-height: 18px; white-space: nowrap; cursor: pointer;
  font-variant-numeric: tabular-nums;
}
.ah-usage-trigger:hover { background: var(--ah-hover); color: var(--ah-ink); }
.ah-usage-tabs { display: flex; align-items: center; gap: 2px; }
.ah-usage-tab {
  flex: 1 1 0; min-width: 0; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  padding: 5px 6px; border: 1px solid transparent; border-radius: 7px;
  background: transparent; color: var(--ah-ink-2); font-size: 11.5px; white-space: nowrap; cursor: pointer;
}
.ah-usage-tab:hover { background: var(--ah-hover); color: var(--ah-ink); }
.ah-usage-tab.is-active {
  background: var(--ah-panel-3); color: var(--ah-ink); border-color: var(--ah-line);
}
.ah-usage-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; }
.ah-usage-icon-btn {
  flex: none; width: 24px; height: 24px; display: grid; place-items: center;
  padding: 0; border: 0; border-radius: 7px; background: transparent; color: var(--ah-ink-2); cursor: pointer;
}
.ah-usage-icon-btn:hover { background: var(--ah-hover); color: var(--ah-ink); }
.ah-usage-icon-btn.is-loading svg { animation: ah-usage-spin .8s linear infinite; }
@keyframes ah-usage-spin { to { transform: rotate(360deg); } }
.ah-usage-section-title {
  margin: 3px 0 0; font-size: 11px; font-weight: 600; letter-spacing: .01em; color: var(--ah-ink-3);
}
.ah-usage-accounts { display: flex; flex-direction: column; gap: 6px; }
.ah-usage-card {
  padding: 9px 10px; border: 1px solid var(--ah-line); border-radius: 10px;
  display: flex; flex-direction: column; gap: 4px;
}
.ah-usage-account-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.ah-usage-account-name {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 12px; font-weight: 500; color: var(--ah-ink);
}
.ah-usage-badge {
  flex: none; padding: 1px 6px; border: 1px solid var(--ah-line-2); border-radius: 999px;
  font-size: 10px; line-height: 15px; color: var(--ah-brand);
}
.ah-usage-credits { display: flex; align-items: baseline; gap: 5px; margin-top: 1px; }
.ah-usage-credits-value {
  font-size: 22px; line-height: 1.15; font-weight: 600; letter-spacing: -.015em;
  font-variant-numeric: tabular-nums; color: var(--ah-ink);
}
.ah-usage-credits-unit { font-size: 11px; color: var(--ah-ink-2); }
.ah-usage-expiry { font-size: 10.5px; line-height: 1.45; color: var(--ah-ink-3); }
.ah-usage-muted { font-size: 11.5px; color: var(--ah-ink-3); }
.ah-usage-notice {
  padding: 7px 9px; border-radius: 8px; background: var(--ah-hover);
  font-size: 11.5px; line-height: 1.55; color: var(--ah-ink-2);
}
.ah-usage-notice.is-error { color: var(--ah-ink); border: 1px solid var(--ah-line); background: transparent; }
.ah-usage-models {
  border: 1px solid var(--ah-line); border-radius: 10px; overflow: hidden;
}
.ah-usage-model-row {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 6px 9px; border-top: 1px solid var(--ah-line);
}
.ah-usage-model-row:first-child { border-top: 0; }
.ah-usage-model-name {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 11.5px; color: var(--ah-ink);
}
.ah-usage-model-side { flex: none; display: inline-flex; align-items: center; gap: 5px; }
.ah-usage-promo {
  max-width: 76px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  padding: 0 5px; border-radius: 999px; background: var(--ah-hover);
  font-size: 10px; line-height: 16px; color: var(--ah-brand);
}
.ah-usage-base { font-size: 10.5px; color: var(--ah-ink-3); font-variant-numeric: tabular-nums; }
.ah-usage-mult {
  font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--ah-ink);
}
.ah-usage-dialog-backdrop {
  position: fixed; inset: 0; z-index: 2147483000; display: flex; align-items: center; justify-content: center;
  padding: 20px; background: rgba(0, 0, 0, .44);
}
.ah-usage-dialog {
  width: min(460px, calc(100vw - 32px)); max-height: min(84vh, 740px);
  display: flex; flex-direction: column; overflow: hidden; outline: none;
  background: var(--ah-panel); color: var(--ah-ink);
  border: 1px solid var(--ah-line-2); border-radius: 14px;
  box-shadow: 0 18px 60px rgba(0, 0, 0, .36);
  font-size: 12.5px; line-height: 1.45;
}
.ah-usage-dialog-head {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
  padding: 14px 16px 9px;
}
.ah-usage-dialog-title { margin: 0; font-size: 15px; line-height: 1.3; font-weight: 600; color: var(--ah-ink); }
.ah-usage-dialog-subtitle { margin-top: 3px; font-size: 11px; color: var(--ah-ink-3); }
.ah-usage-dialog .ah-usage-tabs { padding: 0 16px 10px; gap: 3px; }
.ah-usage-dialog .ah-usage-tab { flex: 0 1 auto; padding: 6px 10px; font-size: 12px; }
.ah-usage-dialog-body {
  flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 0 16px 12px;
  display: flex; flex-direction: column; gap: 8px;
}
.ah-usage-dialog .ah-usage-models { max-height: none; }
.ah-usage-dialog .ah-usage-model-name { max-width: 220px; font-size: 12px; }
.ah-usage-dialog .ah-usage-model-row { padding: 7px 10px; }
.ah-usage-dialog .ah-usage-credits-value { font-size: 24px; }
.ah-usage-dialog-foot {
  flex: none; padding: 9px 16px 11px; border-top: 1px solid var(--ah-line);
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  font-size: 10.5px; line-height: 1.45; color: var(--ah-ink-3);
}
.ah-context-list { display: flex; flex-direction: column; gap: 6px; }
.ah-context-choice {
  width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 10px 12px; border: 1px solid var(--ah-line); border-radius: 10px;
  background: var(--ah-panel-3); color: var(--ah-ink); text-align: left; cursor: pointer;
}
.ah-context-choice:hover:not(:disabled) { background: var(--ah-hover); }
.ah-context-choice:disabled { opacity: .6; cursor: default; }
.ah-context-choice[aria-pressed="true"] { border-color: var(--ah-brand); }
.ah-context-choice-main { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.ah-context-choice-title { font-size: 13px; line-height: 1.3; font-weight: 600; color: var(--ah-ink); font-variant-numeric: tabular-nums; }
.ah-context-choice-sub { font-size: 11px; color: var(--ah-ink-3); }
.ah-context-choice-check { flex: none; font-size: 11.5px; font-weight: 600; color: var(--ah-brand); }
.ah-context-note { margin: 2px 0 0; font-size: 11.5px; line-height: 1.6; color: var(--ah-ink-3); }
.ah-context-status { padding: 14px 2px; font-size: 12.5px; line-height: 1.6; color: var(--ah-ink-2); }
.ah-context-status.is-error { color: var(--dsw-alias-label-danger, #ff8a80); }
@media (max-width: 480px) {
  .ah-usage-dialog-backdrop { padding: 8px; }
  .ah-usage-dialog { width: calc(100vw - 16px); max-height: 88vh; }
  .ah-usage-dialog .ah-usage-tab { padding: 6px 7px; font-size: 11.5px; }
}
@media (prefers-reduced-motion: reduce) {
  .ah-usage-icon-btn.is-loading svg { animation: none; }
}
`;

    function formatCredits(value) {
      try {
        return new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value);
      } catch {
        return String(value);
      }
    }

    function formatMultiplier(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
      return `${Number(value.toFixed(3))}x`;
    }

    function formatCreditTotal(value) {
      try {
        return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(value);
      } catch {
        return String(Math.round(value));
      }
    }

    function formatContext(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—';
      if (value >= 1000000) {
        const millions = value / 1000000;
        return `${Number.isInteger(millions) ? millions : Number(millions.toFixed(2))}M`;
      }
      if (value >= 1000) {
        const thousands = value / 1000;
        return `${Number.isInteger(thousands) ? thousands : Number(thousands.toFixed(1))}K`;
      }
      return String(value);
    }

    function readoutCredits(data) {
      const accounts = Array.isArray(data?.accounts) ? data.accounts : [];
      if (accounts.length === 0) return null;
      // Match the connector's composer readout: show the balance of the
      // currently selected account, not a sum across accounts in the pool.
      const account = accounts.find((item) => item?.selected) || accounts[0];
      return typeof account?.credits === 'number' && Number.isFinite(account.credits) ? account.credits : null;
    }

    function formatDate(atMs) {
      try {
        return new Intl.DateTimeFormat(undefined, {
          month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
        }).format(new Date(atMs));
      } catch {
        return new Date(atMs).toLocaleString();
      }
    }

    function RefreshIcon() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M13.2 6.1A5.6 5.6 0 1 0 13.4 9.8M13.2 2.9v3.4H9.8',
          stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
        }));
    }

    function CloseIcon() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M4 4l8 8M12 4l-8 8',
          stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round',
        }));
    }

    function WalletIcon() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 2.2, y: 3.4, width: 11.6, height: 9.4, rx: 2, stroke: 'currentColor', strokeWidth: 1.3 }),
        h('path', { d: 'M2.2 6.3h11.6M10.5 9.3h1.8', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }));
    }

    function useUsage(providerId, refreshToken) {
      const [state, setState] = useState({ loading: true, data: null, error: false, providerId: null });
      useEffect(() => {
        if (!providerId) return undefined;
        return subscribeUsage(providerId, (data) => {
          setState({ loading: false, data, error: false, providerId });
        });
      }, [providerId]);
      useEffect(() => {
        if (!providerId) {
          setState({ loading: false, data: null, error: false, providerId: null });
          return undefined;
        }
        let cancelled = false;
        let retryTimer = null;
        setState((prev) => ({
          loading: true,
          data: prev.providerId === providerId ? prev.data : null,
          error: false,
          providerId,
        }));
        const query = `?provider=${encodeURIComponent(providerId)}${refreshToken ? '&refresh=1' : ''}`;
        const load = (attempt) => {
          fetch(`${USAGE_URL}${query}`, { headers: { accept: 'application/json' } })
            .then(async (response) => {
              if (!response.ok) throw new Error(`HTTP ${response.status}`);
              return response.json();
            })
            .then((data) => {
              if (cancelled) return;
              if (!data || data.ok === false) throw new Error('bad response');
              setState({ loading: false, data, error: false, providerId });
              publishUsage(providerId, data);
            })
            .catch(() => {
              if (cancelled) return;
              // Cold connector reads can briefly fail while the connector warms
              // up. Retry once before leaving the readout on its fallback dash.
              if (attempt === 0) {
                retryTimer = window.setTimeout(() => load(1), 1500);
                return;
              }
              setState((prev) => ({ ...prev, loading: false, error: true, providerId }));
            });
        };
        load(0);
        return () => {
          cancelled = true;
          if (retryTimer !== null) window.clearTimeout(retryTimer);
        };
      }, [providerId, refreshToken]);
      return state;
    }

    function ProviderTabs({ active, onChange, t, short, firstTabRef, idPrefix }) {
      return h('div', { className: 'ah-usage-tabs', role: 'tablist', 'aria-label': t('tabs.label') },
        PROVIDERS.map((provider, index) => {
          const selected = active === provider.id;
          return h('button', {
            key: provider.id,
            id: `${idPrefix}-tab-${provider.id}`,
            ref: index === 0 ? firstTabRef : undefined,
            type: 'button',
            role: 'tab',
            'aria-selected': selected,
            'aria-controls': `${idPrefix}-panel`,
            tabIndex: selected ? 0 : -1,
            className: `ah-usage-tab${selected ? ' is-active' : ''}`,
            onClick: () => onChange(provider.id),
            onKeyDown: (event) => {
              let nextIndex = index;
              if (event.key === 'ArrowRight') nextIndex = (index + 1) % PROVIDERS.length;
              else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + PROVIDERS.length) % PROVIDERS.length;
              else if (event.key === 'Home') nextIndex = 0;
              else if (event.key === 'End') nextIndex = PROVIDERS.length - 1;
              else return;
              event.preventDefault();
              const parent = event.currentTarget.parentElement;
              onChange(PROVIDERS[nextIndex].id);
              window.requestAnimationFrame(() => parent?.querySelectorAll('[role="tab"]')[nextIndex]?.focus());
            },
          },
          h('span', { className: 'ah-usage-dot', style: { background: provider.accent }, 'aria-hidden': 'true' }),
          t(short ? provider.shortKey : provider.labelKey));
        }));
    }

    function RefreshButton({ loading, onClick, t, label }) {
      return h('button', {
        type: 'button',
        className: `ah-usage-icon-btn${loading ? ' is-loading' : ''}`,
        onClick,
        'aria-label': t('aria.refresh', { name: label }),
        title: t('action.refresh'),
      }, h(RefreshIcon));
    }

    function ModelTable({ models, supported, t }) {
      if (!supported) return h('div', { className: 'ah-usage-notice' }, t('doubao.noRates'));
      if (!Array.isArray(models) || models.length === 0) {
        return h('div', { className: 'ah-usage-notice' }, t('models.empty'));
      }
      return h('div', { className: 'ah-usage-models', role: 'list' },
        models.map((model) => {
          const hasDiscount = typeof model.baseMultiplier === 'number'
            && typeof model.multiplier === 'number'
            && model.baseMultiplier !== model.multiplier;
          return h('div', {
            key: model.id,
            className: 'ah-usage-model-row',
            role: 'listitem',
            title: model.promoHover || undefined,
          },
          h('span', { className: 'ah-usage-model-name' }, model.name),
          h('span', { className: 'ah-usage-model-side' },
            model.promoLabel ? h('span', { className: 'ah-usage-promo' }, model.promoLabel) : null,
            hasDiscount ? h('s', {
              className: 'ah-usage-base',
              'aria-label': t('models.base', { value: formatMultiplier(model.baseMultiplier) }),
            }, formatMultiplier(model.baseMultiplier)) : null,
            h('span', { className: 'ah-usage-mult' }, formatMultiplier(model.multiplier))));
        }));
    }

    function AccountCard({ account, creditSupported, kind, t }) {
      const hasCredits = typeof account.credits === 'number' && Number.isFinite(account.credits);
      const displayName = kind === 'doubao' ? t('doubao.account') : (account.name || t('doubao.account'));
      return h('div', { className: 'ah-usage-card' },
        h('div', { className: 'ah-usage-account-head' },
          h('span', { className: 'ah-usage-account-name', title: displayName }, displayName),
          account.selected ? h('span', { className: 'ah-usage-badge' }, t('badge.current')) : null),
        creditSupported
          ? (hasCredits
            ? h('div', null,
              h('div', {
                className: 'ah-usage-credits',
                'aria-label': t('aria.credits', { name: account.name, value: formatCredits(account.credits) }),
              },
              h('span', { className: 'ah-usage-credits-value' }, formatCredits(account.credits)),
              h('span', { className: 'ah-usage-credits-unit' }, t('credits.unit'))),
              account.expiringSoon !== null && account.expiringSoon !== undefined
                ? h('div', { className: 'ah-usage-expiry' }, t('credits.expiring', { amount: formatCredits(account.expiringSoon) }))
                : null,
              typeof account.expiryAt === 'number'
                ? h('div', { className: 'ah-usage-expiry' }, t('credits.expiresAt', { date: formatDate(account.expiryAt) }))
                : null)
            : h('div', { className: 'ah-usage-muted' }, t('credits.missing')))
          : null,
        account.accountMasked
          ? h('div', { className: 'ah-usage-expiry' }, t('doubao.maskedId', { id: account.accountMasked }))
          : null);
    }

    function unavailableText(data, t) {
      const reason = String(data?.reason || '');
      if (reason === 'connector-unavailable' || reason === 'host-unavailable') return t('state.unavailable.connector');
      if (reason === 'cli-missing') return t('state.unavailable.cli');
      if (reason === 'not-signed-in') return t('state.unavailable.signin');
      return t('state.unavailable.generic');
    }

    function ProviderContent({ state, t }) {
      const { loading, data, error } = state;
      if (loading && !data) {
        return h('div', { className: 'ah-usage-notice', role: 'status' }, t('state.loading'));
      }
      if (!data) {
        return h('div', { className: 'ah-usage-notice is-error', role: 'alert' }, t('state.requestFailed'));
      }
      if (!data.available) {
        return h('div', { className: 'ah-usage-notice is-error', role: 'status' }, unavailableText(data, t));
      }
      const accounts = Array.isArray(data.accounts) ? data.accounts : [];
      const nodes = [];
      if (error) {
        nodes.push(h('div', { key: 'stale', className: 'ah-usage-notice is-error', role: 'status' }, t('state.refreshFailed')));
      }
      nodes.push(h('div', { key: 'accounts-title', className: 'ah-usage-section-title' }, t('section.accounts')));
      if (accounts.length > 0) {
        nodes.push(h('div', { key: 'accounts', className: 'ah-usage-accounts' },
          accounts.map((account, index) => h(AccountCard, {
            key: `${account.name}-${index}`,
            account,
            creditSupported: data.creditSupported === true,
            kind: data.kind,
            t,
          }))));
      } else {
        nodes.push(h('div', { key: 'accounts-empty', className: 'ah-usage-notice' }, t('state.accountsEmpty')));
      }
      if (data.creditSupported && data.creditsUnavailable) {
        nodes.push(h('div', { key: 'credits-missing', className: 'ah-usage-notice' }, t('notice.creditsUnavailable')));
      }
      if (!data.creditSupported) {
        nodes.push(h('div', { key: 'doubao-credits', className: 'ah-usage-notice' }, t('doubao.noCredits')));
      }
      nodes.push(h('div', { key: 'models-title', className: 'ah-usage-section-title' }, t('section.models')));
      nodes.push(h(ModelTable, {
        key: 'models',
        models: data.models,
        supported: data.multiplierSupported === true,
        t,
      }));
      return h(React.Fragment, null, nodes);
    }

    let usageDialog = null;

    function closeUsageDialog() {
      const current = usageDialog;
      if (!current) return;
      usageDialog = null;
      try { current.root.unmount(); } catch { /* already unmounted */ }
      current.host.remove();
    }

    // Mount the dialog as its own React root so it works from both the composer
    // button and the model-menu row, including hosts whose restyled model menu
    // does not support the native options-pane API (Claude theme).
    function openUsageDialog(t, initialProvider) {
      closeUsageDialog();
      // A module hot-reload or an earlier failed mount may have left an empty
      // host behind; only the dialog opened right now should own the page.
      document.querySelectorAll('.ah-usage-portal').forEach((node) => node.remove());
      const host = document.createElement('div');
      host.className = 'ah-usage-portal';
      document.body.appendChild(host);
      const root = ReactDOMClient.createRoot(host);
      usageDialog = { root, host };
      root.render(h(I18nContext.Provider, { value: t },
        h(ProviderDialogInner, {
          initialProvider: initialProvider || PROVIDERS[0].id,
          onClose: closeUsageDialog,
          t,
        })));
    }

    function UsageTrigger(props) {
      const t = useLocale(props);
      const current = useEffectiveSelection(props.directory, props);
      const active = PROVIDERS.find((provider) => provider.id === current?.provider) || null;
      const [refreshToken, setRefreshToken] = useState(0);
      useEffect(() => {
        if (!active) return undefined;
        const timer = window.setInterval(() => setRefreshToken((value) => value + 1), 300000);
        return () => window.clearInterval(timer);
      }, [active?.id]);
      useEffect(() => {
        if (!active || !current?.model) return undefined;
        const timer = window.setTimeout(() => {
          fetch(PREWARM_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              provider: active.id,
              model: current.model,
              sessionId: typeof props.sessionId === 'string' ? props.sessionId : '',
            }),
          }).catch(() => {});
        }, 120);
        return () => window.clearTimeout(timer);
      }, [active?.id, current?.model, props.sessionId]);
      const usage = useUsage(active?.id ?? null, refreshToken);
      if (!active) return null;
      const data = usage.providerId === active.id ? usage.data : null;
      const settled = usage.providerId === active.id && !usage.loading;
      let value = '…';
      if (data) {
        if (data.available !== true || data.signedIn !== true) {
          value = '—';
        } else if (active.id === 'agenthost-doubao') {
          value = t('readout.signedIn');
        } else {
          const total = readoutCredits(data);
          value = total === null ? '—' : formatCreditTotal(total);
        }
      } else if (settled) {
        value = '—';
      }
      const readout = `${t(active.readoutKey)} · ${value}`;
      return h('span', { className: 'ah-usage-root', style: { display: 'inline-flex', alignItems: 'center' } },
        h('button', {
          type: 'button',
          className: 'ah-usage-trigger',
          onClick: () => openUsageDialog(t, active.id),
          'aria-label': t('readout.aria', { name: t(active.labelKey), value }),
          'aria-haspopup': 'dialog',
          title: t('option.hint'),
        },
        readout));
    }

    function ProviderDialogInner({ initialProvider, onClose, t }) {
      const [providerId, setProviderId] = useState(initialProvider || PROVIDERS[0].id);
      const [refreshToken, setRefreshToken] = useState(0);
      const dialogRef = useRef(null);
      const backdropHandlers = useBackdropDismiss(onClose);
      const usage = useUsage(providerId, refreshToken);

      useEffect(() => {
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            onClose();
            return;
          }
          if (event.key === 'Tab' && dialogRef.current) {
            const focusable = Array.from(dialogRef.current.querySelectorAll(
              'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
            )).filter((node) => node instanceof HTMLElement && node.getClientRects().length > 0);
            if (focusable.length === 0) return;
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
              event.preventDefault();
              last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
              event.preventDefault();
              first.focus();
            }
          }
        };
        const previous = document.activeElement;
        document.addEventListener('keydown', onKeyDown, true);
        const timer = window.setTimeout(() => dialogRef.current?.focus(), 0);
        return () => {
          document.removeEventListener('keydown', onKeyDown, true);
          window.clearTimeout(timer);
          if (previous && typeof previous.focus === 'function') previous.focus();
        };
      }, [onClose]);

      const meta = PROVIDERS.find((provider) => provider.id === providerId) || PROVIDERS[0];
      return (
        h('div', {
          className: 'ah-usage-backdrop ah-usage-dialog-backdrop',
          ...backdropHandlers,
        },
        h('div', {
          className: 'ah-usage-dialog',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'ah-usage-dialog-title',
          tabIndex: -1,
          ref: dialogRef,
        },
        h('div', { className: 'ah-usage-dialog-head' },
          h('div', null,
            h('h2', { id: 'ah-usage-dialog-title', className: 'ah-usage-dialog-title' }, t('dialog.title')),
            h('div', { className: 'ah-usage-dialog-subtitle' }, t('dialog.subtitle'))),
          h('button', {
            type: 'button',
            className: 'ah-usage-icon-btn',
            onClick: onClose,
            'aria-label': t('action.close'),
          }, h(CloseIcon))),
        h(ProviderTabs, { active: providerId, onChange: setProviderId, t, short: false, idPrefix: 'ah-usage-dialog' }),
        h('div', {
          id: 'ah-usage-dialog-panel',
          className: 'ah-usage-dialog-body',
          role: 'tabpanel',
          'aria-labelledby': `ah-usage-dialog-tab-${providerId}`,
        },
          h(ProviderContent, { state: usage, t })),
        h('div', { className: 'ah-usage-dialog-foot' },
          h('span', null, t('footer.local')),
          h(RefreshButton, {
            loading: usage.loading,
            onClick: () => setRefreshToken((value) => value + 1),
            t,
            label: t(meta.labelKey),
          })))));
    }

    function UsageOption(props) {
      const t = useLocale(props);
      const current = useEffectiveSelection(props.directory, props);
      const active = PROVIDERS.find((provider) => provider.id === current?.provider) || null;
      const disabled = props.locked === true;
      return h('button', {
        type: 'button',
        role: 'menuitem',
        className: 'ah-usage-option',
        disabled,
        onClick: (event) => {
          if (disabled) return;
          event.preventDefault();
          event.stopPropagation();
          props.dismiss?.();
          openUsageDialog(t, active?.id);
        },
      },
      h('span', { className: 'ah-usage-option-icon' }, h(WalletIcon)),
      h('span', { className: 'ah-usage-option-text' },
        h('span', { className: 'ah-usage-option-label' }, t('option.label')),
        h('span', { className: 'ah-usage-option-hint' }, t('option.hint'))),
      active ? h('span', { className: 'ah-usage-option-current' }, t('option.current', { name: t(active.labelKey) })) : null);
    }

    let contextDialog = null;

    function closeContextDialog() {
      const current = contextDialog;
      if (!current) return;
      contextDialog = null;
      try { current.root.unmount(); } catch { /* already unmounted */ }
      current.host.remove();
    }

    function openContextDialog(t, providerId, model) {
      closeContextDialog();
      document.querySelectorAll('.ah-context-portal').forEach((node) => node.remove());
      const host = document.createElement('div');
      host.className = 'ah-context-portal';
      document.body.appendChild(host);
      const root = ReactDOMClient.createRoot(host);
      contextDialog = { root, host };
      root.render(h(I18nContext.Provider, { value: t },
        h(ContextDialogInner, {
          providerId: providerId || PROVIDERS[0].id,
          model: model || '',
          onClose: closeContextDialog,
          t,
        })));
    }

    function formatTokenCount(value) {
      try { return new Intl.NumberFormat().format(value); } catch { return String(value); }
    }

    function ContextIcon() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 2.2, y: 2.6, width: 11.6, height: 10.8, rx: 2, stroke: 'currentColor', strokeWidth: 1.3 }),
        h('path', { d: 'M5 6.2h6M5 8.7h6M5 11.2h3.5', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }));
    }

    function ContextDialogInner({ providerId, model, onClose, t }) {
      const [state, setState] = useState({ loading: true, data: null, error: null, saving: null, saveError: null });
      const [retryToken, setRetryToken] = useState(0);
      const dialogRef = useRef(null);
      const aliveRef = useRef(true);
      const saveSeq = useRef(0);
      const backdropHandlers = useBackdropDismiss(onClose);
      const meta = PROVIDERS.find((provider) => provider.id === providerId) || PROVIDERS[0];

      useEffect(() => {
        aliveRef.current = true;
        return () => { aliveRef.current = false; };
      }, []);

      useEffect(() => {
        let cancelled = false;
        setState((previous) => ({ ...previous, loading: true, error: null }));
        const query = new URLSearchParams({ provider: providerId, model: model || '' });
        fetch(`${CONTEXT_URL}?${query.toString()}`)
          .then(async (response) => {
            const data = await response.json().catch(() => null);
            if (!response.ok || !data?.ok) throw new Error(data?.error || 'request failed');
            return data;
          })
          .then((data) => {
            if (!cancelled) setState((previous) => ({ ...previous, loading: false, data, error: null }));
          })
          .catch((error) => {
            if (!cancelled) setState((previous) => ({ ...previous, loading: false, error: error?.message || String(error) }));
          });
        return () => { cancelled = true; };
      }, [providerId, model, retryToken]);

      useEffect(() => {
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            onClose();
            return;
          }
          if (event.key === 'Tab' && dialogRef.current) {
            const focusable = Array.from(dialogRef.current.querySelectorAll(
              'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
            )).filter((node) => node instanceof HTMLElement && node.getClientRects().length > 0);
            if (focusable.length === 0) return;
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
              event.preventDefault();
              last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
              event.preventDefault();
              first.focus();
            }
          }
        };
        const previous = document.activeElement;
        document.addEventListener('keydown', onKeyDown, true);
        const timer = window.setTimeout(() => dialogRef.current?.focus(), 0);
        return () => {
          document.removeEventListener('keydown', onKeyDown, true);
          window.clearTimeout(timer);
          if (previous && typeof previous.focus === 'function') previous.focus();
        };
      }, [onClose]);

      const choose = (value) => {
        if (state.saving !== null) return;
        const request = ++saveSeq.current;
        setState((previous) => ({ ...previous, saving: value === null ? 'default' : value, saveError: null }));
        fetch(CONTEXT_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider: providerId, model: model || '', contextWindow: value }),
        })
          .then(async (response) => {
            const data = await response.json().catch(() => null);
            if (!response.ok || !data?.ok) throw new Error(data?.error || 'save failed');
            return data;
          })
          .then((data) => {
            if (!aliveRef.current || request !== saveSeq.current) return;
            setState((previous) => ({ ...previous, data, saving: null, saveError: null }));
          })
          .catch((error) => {
            if (!aliveRef.current || request !== saveSeq.current) return;
            setState((previous) => ({ ...previous, saving: null, saveError: error?.message || String(error) }));
          });
      };

      const data = state.data;
      const saving = state.saving !== null;
      let content = null;
      if (state.loading && !data) {
        content = h('div', { className: 'ah-context-status' }, t('context.loading'));
      } else if (state.error && !data) {
        content = h('div', { className: 'ah-context-status is-error' },
          h('div', null, t('context.error')),
          h('button', {
            type: 'button',
            className: 'ah-usage-tab',
            style: { flex: '0 0 auto', marginTop: '8px', paddingLeft: 0 },
            onClick: () => setRetryToken((value) => value + 1),
          }, t('action.retry')));
      } else if (data && !data.supported) {
        const message = providerId === 'agenthost-doubao' ? t('context.unsupportedDoubao') : t('context.unsupported');
        content = h('div', { className: 'ah-context-status' },
          h('div', null, message),
          data.error ? h('div', { style: { marginTop: '4px', opacity: 0.75 } }, data.error) : null);
      } else if (data) {
        const defaultSelected = data.preference === null || data.preferenceValid === false;
        const rows = [];
        rows.push(h('button', {
          key: 'default',
          type: 'button',
          className: 'ah-context-choice',
          'aria-pressed': defaultSelected,
          disabled: saving,
          onClick: () => choose(null),
        },
        h('span', { className: 'ah-context-choice-main' },
          h('span', { className: 'ah-context-choice-title' }, t('context.default')),
          h('span', { className: 'ah-context-choice-sub' },
            data.defaultValue != null ? t('context.defaultHint', { value: formatContext(data.defaultValue) }) : t('context.default'))),
        defaultSelected ? h('span', { className: 'ah-context-choice-check' }, t('context.current')) : null));
        for (const option of data.options) {
          const selected = data.preferenceValid === true && data.preference === option.value;
          rows.push(h('button', {
            key: option.value,
            type: 'button',
            className: 'ah-context-choice',
            'aria-pressed': selected,
            disabled: saving,
            onClick: () => choose(option.value),
          },
          h('span', { className: 'ah-context-choice-main' },
            h('span', { className: 'ah-context-choice-title' }, formatContext(option.value)),
            h('span', { className: 'ah-context-choice-sub' }, t('context.tokens', { value: formatTokenCount(option.value) }))),
          selected ? h('span', { className: 'ah-context-choice-check' }, t('context.current')) : null));
        }
        content = h(React.Fragment, null,
          data.preference !== null && data.preferenceValid === false
            ? h('div', { className: 'ah-usage-notice' }, t('context.preferenceIgnored'))
            : null,
          h('div', { className: 'ah-context-list' }, rows),
          state.saveError
            ? h('div', { className: 'ah-usage-notice is-error' }, t('context.saveError', { message: state.saveError }))
            : null);
      }

      return h('div', {
        className: 'ah-usage-backdrop ah-usage-dialog-backdrop',
        ...backdropHandlers,
      },
      h('div', {
        className: 'ah-usage-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'ah-context-dialog-title',
        tabIndex: -1,
        ref: dialogRef,
      },
      h('div', { className: 'ah-usage-dialog-head' },
        h('div', null,
          h('h2', { id: 'ah-context-dialog-title', className: 'ah-usage-dialog-title' }, t('context.dialog.title')),
          h('div', { className: 'ah-usage-dialog-subtitle' },
            t('context.dialog.subtitle', { provider: t(meta.labelKey), model: model || '—' }))),
        h('button', {
          type: 'button',
          className: 'ah-usage-icon-btn',
          onClick: onClose,
          'aria-label': t('action.close'),
        }, h(CloseIcon))),
      h('div', { className: 'ah-usage-dialog-body' }, content),
      h('div', { className: 'ah-usage-dialog-foot' },
        h('span', null, t('context.note')))));
    }

    function ContextOption(props) {
      const t = useLocale(props);
      const current = useEffectiveSelection(props.directory, props);
      const active = PROVIDERS.find((provider) => provider.id === current?.provider) || null;
      const contextKey = active ? `${active.id}\u0000${current?.model || ''}` : null;
      const [context, setContext] = useState(null);
      useEffect(() => {
        setContext(null);
        if (!active || !contextKey) return undefined;
        let cancelled = false;
        const key = contextKey;
        const query = new URLSearchParams({ provider: active.id, model: current?.model || '', probe: '0' });
        fetch(`${CONTEXT_URL}?${query.toString()}`)
          .then(async (response) => {
            const data = await response.json().catch(() => null);
            if (!response.ok || !data?.ok) throw new Error('context request failed');
            return data;
          })
          .then((data) => { if (!cancelled) setContext({ key, data }); })
          .catch(() => { if (!cancelled) setContext(null); });
        return () => { cancelled = true; };
      }, [contextKey]);
      const contextData = context && context.key === contextKey ? context.data : null;

      const isDoubao = active?.id === 'agenthost-doubao';
      const disabled = props.locked === true || !active || isDoubao;
      let hint = t('context.option.hint');
      if (!active) hint = t('context.option.hintPick');
      else if (isDoubao) hint = t('context.option.hintUnsupported');
      const valueLabel = isDoubao ? '128K' : (contextData?.currentValue ? formatContext(contextData.currentValue) : t('context.option.adjustable'));
      return h('button', {
        type: 'button',
        role: 'menuitem',
        className: 'ah-usage-option ah-context-option',
        disabled,
        'aria-label': t('context.ariaOpen', { value: valueLabel }),
        onClick: (event) => {
          if (disabled) return;
          event.preventDefault();
          event.stopPropagation();
          props.dismiss?.();
          openContextDialog(t, active.id, current?.model || '');
        },
      },
      h('span', { className: 'ah-usage-option-icon' }, h(ContextIcon)),
      h('span', { className: 'ah-usage-option-text' },
        h('span', { className: 'ah-usage-option-label' }, t('context.option.label')),
        h('span', { className: 'ah-usage-option-hint' }, hint)),
      active ? h('span', { className: 'ah-usage-option-current' }, valueLabel) : null);
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, LOCALE), 'dsh-agenthost: locale');
      const t = ctx.locale.bind(NS);
      const directoryFor = (sessionId) => {
        try {
          if (!sessionId || !ctx.modelDirectories) return null;
          return ctx.modelDirectories.directoryFor(sessionId).store;
        } catch {
          return null;
        }
      };
      ctx.effect(() => {
        const style = document.createElement('style');
        style.id = 'ah-usage-style';
        style.textContent = CSS;
        document.head.appendChild(style);
        return () => style.remove();
      }, 'dsh-agenthost: usage styles');
      ctx.effect(() => ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
        name: 'conversation.input.right',
        id: 'agenthost-usage-trigger',
        order: 24,
        locale: NS,
        inject: (sessionId) => ({ t, directory: directoryFor(sessionId) }),
      }, UsageTrigger)), 'dsh-agenthost: usage trigger');
      ctx.effect(() => ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
        name: 'conversation.input.model.options',
        id: 'agenthost-usage-option',
        order: 20,
        locale: NS,
        inject: (sessionId) => ({ t, directory: directoryFor(sessionId) }),
      }, UsageOption)), 'dsh-agenthost: usage option');
      ctx.effect(() => ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
        name: 'conversation.input.model.options',
        id: 'agenthost-context-option',
        order: 21,
        locale: NS,
        inject: (sessionId) => ({ t, directory: directoryFor(sessionId) }),
      }, ContextOption)), 'dsh-agenthost: context option');
      ctx.effect(() => () => { closeUsageDialog(); closeContextDialog(); }, 'dsh-agenthost: dialog cleanup');
    }

    return {
      name: 'agenthost',
      inject: ['slots', 'locale', 'modelDirectories'],
      apply,
    };
  },
});
