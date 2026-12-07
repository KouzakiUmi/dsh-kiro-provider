// 会话输入框右侧药丸：上下文窗口档位药丸 + Kiro 额度监测药丸。
// 上下文药丸按模型持久化到插件配置，以原生窗口封顶；只调整广告给 DSH 的上下文预算，不改上游请求。
// 额度药丸轮询缓存状态并支持弹窗详情 + 手动刷新（op: 'usage'）。

const QUOTA_MINI_HEIGHTS = [6, 5, 4, 3];

const QUOTA_PILL_TONES = {
  error: { tone: 'danger', tinted: true, badge: '失败' },
  critical: { tone: 'danger', tinted: true, badge: '分项已用尽' },
  danger: { tone: 'danger', tinted: true, badge: '紧张' },
  stale: { tone: 'warn', tinted: true, badge: '缓存' },
  partial: { tone: 'warn', tinted: true, badge: '未报全' },
  recheck: { tone: 'neutral', tinted: false, badge: '需重查' },
  multiple: { tone: 'neutral', tinted: false, badge: '分项' },
  other: { tone: 'warn', tinted: true, badge: '有余量' },
  warn: { tone: 'warn', tinted: true, badge: '偏少' },
  'need-login': { tone: 'warn', tinted: true, badge: '需登录' },
  empty: { tone: 'neutral', tinted: false, badge: '暂无' },
  unsupported: { tone: 'neutral', tinted: false, badge: '账户页' },
  good: { tone: 'ok', tinted: false, badge: '' },
};

function useDirectoryState(directory) {
  const subscribe = React.useCallback(listener => (directory?.store ? directory.store.subscribe(listener) : () => {}), [directory]);
  const getSnapshot = React.useCallback(() => directory?.store?.getSnapshot() ?? null, [directory]);
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function registerInputSlot(ctx, call, { id, order, label, component }) {
  if (typeof ctx.inject !== 'function') return;
  ctx.inject(['modelDirectories'], scope => {
    scope.effect(() => scope.slots.inject('conversation.input.right', () => scope.slots.register({
      name: 'conversation.input.right', id, order,
      inject: sessionId => ({ directory: scope.modelDirectories.directoryFor(sessionId), call, sessionId }),
    }, component)), label);
  });
}

function quotaPillView(view, rpcError, now) {
  if (!view) {
    return rpcError
      ? { kind: 'error', tone: 'danger', tinted: true, badge: '失败', stale: false, bars: [], label: 'Kiro 额度读取失败' }
      : { kind: 'loading', tone: 'neutral', tinted: false, badge: '…', stale: false, bars: [], label: '正在读取 Kiro 额度' };
  }
  const usage = view.usage;
  const status = quotaStatusView(usage, quotaContext(view, now, rpcError));
  const bars = usage?.supported && !oauthPending(view)
    ? visibleWindows(usage, now).filter(w => usablePct(w) && !resetDue(w, now)).slice(0, 4) : [];
  const tone = QUOTA_PILL_TONES[status.kind] ?? QUOTA_PILL_TONES.good;
  const barSummary = bars.map(w => `${windowName(w)} 剩余 ${leftLabel(w)}`).join(' · ');
  const label = barSummary
    ? `Kiro 额度：${barSummary}${status.kind !== 'good' ? `（${status.label}）` : ''}`
    : `Kiro 额度：${status.label}`;
  return { kind: status.kind, tone: tone.tone, tinted: tone.tinted, badge: tone.badge, stale: status.kind === 'stale', bars, label };
}

function MiniBars({ windows }) {
  return h('span', { className: 'kiro-quota-mini', 'aria-hidden': 'true' },
    windows.map((window, i) => {
      const left = leftPct(window);
      return h('span', {
        key: `${window.kind}-${i}`,
        className: 'kiro-quota-mini-track',
        style: { height: `${QUOTA_MINI_HEIGHTS[i] ?? 3}px` },
      }, h('span', {
        className: 'kiro-quota-mini-fill',
        'data-tone': remainingTone(window.percent),
        style: { width: `${left}%` },
      }));
    }));
}

export function KiroContextPill({ directory, call, sessionId }) {
  const state = useDirectoryState(directory);
  const current = state?.current;
  const modelId = current?.provider === 'kiro-native' ? current.model : null;
  const [view, setView] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [attempt, setAttempt] = React.useState(0);
  // Reads and writes have independent fences: a background re-read (catalog
  // notification or the periodic refresh) must never cancel a pending save or
  // leave the pill stuck busy, and a save must never suppress a fresh read.
  const readVersion = React.useRef(0);
  const writeVersion = React.useRef(0);
  const identityRef = React.useRef(null);

  React.useEffect(() => {
    const mark = ++readVersion.current;
    // Re-reads (catalog notifications, the periodic refresh and manual retries) must
    // keep the current pill rendered; only a model/session switch starts from blank.
    const identity = modelId ? `${sessionId ?? ''}:${modelId}` : null;
    const identityChanged = identityRef.current !== identity;
    identityRef.current = identity;
    if (identityChanged) {
      // Invalidate an in-flight save so its reply cannot touch the new model's state.
      ++writeVersion.current;
      setBusy(false);
      setView(null);
      setError('');
    }
    if (!modelId) return undefined;
    void call({ op: 'status' }).then(value => {
      if (readVersion.current !== mark) return;
      const row = value.models.find(model => model.id === modelId);
      setView(row ? { row, defaults: value.modelDefaults.find(d => d.id === modelId) } : null);
      if (row) setError('');
    }, () => { if (readVersion.current === mark) setError('读取失败'); });
    return () => { ++readVersion.current; };
  }, [call, modelId, sessionId, attempt, state]);

  React.useEffect(() => {
    if (!modelId) return undefined;
    // ModelDirectory refetches on llm/adapters-updated. Its catalog store then
    // publishes a new snapshot; follow that event and re-read this pill's default.
    return whileVisible(() => setAttempt(n => n + 1), READ_POLL_MS);
  }, [modelId, state]);

  if (!modelId) return null;
  if (error) {
    return h('span', { className: 'kiro-pill', 'data-error': 'true' },
      h('span', { className: 'kiro-pill-error', role: 'alert' }, error),
      h('button', { type: 'button', className: 'kiro-pill-tier', disabled: busy, onClick: () => { setError(''); setAttempt(n => n + 1); } }, '重试'));
  }
  const native = view?.row?.id === modelId ? view.row.contextWindow : undefined;
  if (!native) return null;
  const configuredTier = view.defaults?.contextTier ?? '';
  const options = contextTierOptions(native);
  // Tiers at/above the native window are the same as the default budget. Show
  // the default segment as selected instead of leaving every segment unpressed.
  const tier = options.includes(configuredTier) ? configuredTier : '';
  const effective = effectiveContextWindow(native, tier);
  const nativeLabel = formatTokens(native) || '默认';

  const select = async next => {
    if (busy || next === tier) return;
    const mark = ++writeVersion.current;
    setBusy(true);
    setError('');
    try {
      const value = await call({ op: 'modelContext', id: modelId, contextTier: next });
      if (writeVersion.current !== mark) return;
      // Fence reads that started before the save settled: they may carry older
      // defaults and would otherwise overwrite the just-saved selection.
      ++readVersion.current;
      const row = value.models.find(model => model.id === modelId);
      setView(row ? { row, defaults: value.modelDefaults.find(d => d.id === modelId) } : null);
    } catch {
      if (writeVersion.current === mark) {
        ++readVersion.current;
        setError('保存失败');
      }
    } finally {
      if (writeVersion.current === mark) {
        setBusy(false);
        // Merge a refresh: a read racing the save must not leave stale defaults behind.
        setAttempt(n => n + 1);
      }
    }
  };

  const summary = `当前上下文窗口 ${formatTokens(effective)}（${effective.toLocaleString('zh-CN')} tokens · 原生 ${nativeLabel}）`;
  if (!options.length) {
    return h('span', { className: 'kiro-pill', 'data-readonly': 'true', title: summary }, nativeLabel);
  }
  return h('span', {
    className: 'kiro-pill',
    role: 'group',
    'aria-label': '上下文窗口',
    'aria-busy': busy || undefined,
    title: summary,
  },
  ...options.map(id => h('button', {
    key: id, type: 'button', className: 'kiro-pill-tier', 'aria-pressed': tier === id, disabled: busy,
    title: `${CONTEXT_TIERS[id].toLocaleString('zh-CN')} tokens`, onClick: () => void select(id),
  }, formatTokens(CONTEXT_TIERS[id]))),
  h('button', {
    key: 'default', type: 'button', className: 'kiro-pill-tier', 'aria-pressed': tier === '', disabled: busy,
    title: `原生默认 ${nativeLabel}（${native.toLocaleString('zh-CN')} tokens）`, onClick: () => void select(''),
  }, nativeLabel));
}

export function KiroUsagePill({ directory, call, sessionId }) {
  const state = useDirectoryState(directory);
  const enabled = state?.current?.provider === 'kiro-native';
  const [open, setOpen] = React.useState(false);
  const [view, setView] = React.useState(null);
  const [rpcError, setRpcError] = React.useState('');
  const [refreshing, setRefreshing] = React.useState(false);
  const [now, setNow] = React.useState(() => Date.now());
  const wrapRef = React.useRef(null);
  const triggerRef = React.useRef(null);
  const popRef = React.useRef(null);
  const mountedRef = React.useRef(true);
  const refreshingRef = React.useRef(false);
  const reqSeqRef = React.useRef(0);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  React.useEffect(() => {
    setView(null);
    setRpcError('');
    setOpen(false);
    setRefreshing(false);
    refreshingRef.current = false;
    return () => { ++reqSeqRef.current; };
  }, [enabled, call, sessionId]);

  const loadStatus = React.useCallback(async () => {
    if (!enabled || refreshingRef.current) return;
    const seq = ++reqSeqRef.current;
    setNow(Date.now());
    try {
      const value = await call({ op: 'status' });
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setView(value);
      setRpcError('');
      setNow(Date.now());
    } catch (err) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setRpcError(err?.message || '读取额度失败');
    }
  }, [call, enabled, sessionId]);

  React.useEffect(() => {
    if (!enabled) return undefined;
    return whileVisible(loadStatus, READ_POLL_MS, true);
  }, [enabled, loadStatus]);

  React.useEffect(() => {
    if (enabled && open) void loadStatus();
  }, [enabled, open, loadStatus]);

  // Expire an unverified CLI identity on the local clock, even if every status RPC hangs.
  const expiresAt = view?.usage?.manualOnly && view.usage.at != null ? view.usage.at + CLI_USAGE_TTL_MS : null;
  React.useEffect(() => {
    if (!enabled || expiresAt == null) return undefined;
    const current = Date.now();
    if (expiresAt <= current) { setNow(current); return undefined; }
    const timer = setTimeout(() => setNow(Date.now()), Math.min(CLI_USAGE_TTL_MS, expiresAt - current));
    return () => clearTimeout(timer);
  }, [enabled, expiresAt]);

  React.useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined;
    const onPointerDown = event => {
      if (wrapRef.current && !wrapRef.current.contains(event.target)) setOpen(false);
    };
    const onKeyDown = event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  React.useEffect(() => {
    if (!open || typeof window === 'undefined' || typeof document === 'undefined') return undefined;
    const pop = popRef.current;
    if (!pop) return undefined;
    const resetStyles = () => {
      pop.style.position = '';
      pop.style.left = '';
      pop.style.top = '';
      pop.style.right = '';
      pop.style.bottom = '';
    };
    resetStyles();
    const isGoIslandPanel = document.documentElement?.hasAttribute('data-dsh-go-island')
      && document.documentElement.getAttribute('data-dsh-go-island-form') === 'panel';
    if (!isGoIslandPanel && typeof pop.getBoundingClientRect === 'function') {
      const rect = pop.getBoundingClientRect();
      const vw = document.documentElement?.clientWidth || window.innerWidth || 0;
      const vh = window.innerHeight || 0;
      if (vw > 0 && vh > 0 && (rect.left < 12 || rect.right > vw - 12 || rect.top < 12 || rect.bottom > vh - 12)) {
        const left = Math.max(12, Math.min(rect.left, vw - rect.width - 12));
        const top = Math.max(12, Math.min(rect.top, vh - rect.height - 12));
        pop.style.position = 'fixed';
        pop.style.left = `${left}px`;
        pop.style.top = `${top}px`;
        pop.style.right = 'auto';
        pop.style.bottom = 'auto';
      }
    }
    return resetStyles;
  }, [open, view, rpcError]);

  const refresh = React.useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    setRpcError('');
    const seq = ++reqSeqRef.current;
    const op = view?.usage?.supported && !oauthPending(view) ? 'usage' : 'status';
    if (op === 'usage' && view.usage.manualOnly) setView({ ...view, usage: unreadUsage(view.mode) });
    try {
      const value = await call({ op });
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setView(value);
      setNow(Date.now());
    } catch (err) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setNow(Date.now());
      setRpcError(err?.message || '刷新额度失败');
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        refreshingRef.current = false;
        setRefreshing(false);
      }
    }
  }, [call, view]);

  if (!enabled) return null;

  const pill = quotaPillView(view, rpcError, now);
  const hasBars = pill.bars.length > 0;
  const usage = view?.usage;
  const unsupported = Boolean(view && !usage?.supported);
  const statusOnly = !view || unsupported || oauthPending(view);
  const footText = !view
    ? (rpcError ? '读取失败' : '正在读取…')
    : unsupported
      ? 'CLI 模式'
      : oauthPending(view) ? '尚未登录' : usage?.at ? `上次读取：${formatWhen(usage.at, now)}` : '尚未读取';

  return h('div', { ref: wrapRef, className: 'kiro-quota-pill' },
    h('button', {
      ref: triggerRef,
      type: 'button',
      className: 'kiro-quota-trigger',
      'data-tone': pill.tone,
      'data-tinted': pill.tinted ? 'true' : undefined,
      'data-stale': pill.stale ? 'true' : undefined,
      'data-short': !hasBars ? 'true' : undefined,
      'aria-expanded': open,
      'aria-haspopup': 'dialog',
      'aria-label': pill.label,
      title: pill.label,
      onClick: () => setOpen(v => !v),
    },
      hasBars
        ? h(React.Fragment, null,
          h(MiniBars, { windows: pill.bars }),
          pill.badge ? h('span', { className: 'kiro-quota-badge' }, pill.badge) : null)
        : h(React.Fragment, null,
          h('span', { className: 'kiro-quota-dot', 'aria-hidden': 'true' }),
          h('span', { className: 'kiro-quota-label' }, pill.badge || 'Kiro'))),
    open && h('div', {
      ref: popRef,
      className: 'kiro-quota-popover',
      role: 'dialog',
      'aria-label': 'Kiro 额度详情',
    },
      h('div', { className: 'kiro-quota-head' },
        h('span', { className: 'kiro-quota-title' }, 'Kiro · 额度'),
        usage?.supported && usage.plan && !oauthPending(view) && !manualExpired(usage, now) ? h(Chip, { tone: 'accent' }, usage.plan) : null,
        h('button', {
          type: 'button',
          className: 'kiro-quota-close',
          'aria-label': '关闭额度详情',
          onClick: () => { setOpen(false); triggerRef.current?.focus(); },
        }, '×')),
      h('div', { className: 'kiro-quota-body' },
        !view
          ? (rpcError
            ? h(Notice, { kind: 'error' }, rpcError)
            : h(EmptyState, { loading: true, loadingText: '正在读取额度…' }))
          : h(UsageSummary, { view, now, rpcError })),
      h('div', { className: 'kiro-quota-foot' },
        h('span', null, footText),
        h('button', {
          type: 'button',
          className: 'kiro-quota-refresh',
          disabled: refreshing,
          onClick: () => void refresh(),
        }, refreshing ? '刷新中…' : statusOnly ? '刷新状态' : '刷新额度'))));
}

export function registerContextPill(ctx, call) {
  registerInputSlot(ctx, call, {
    id: 'kiro-provider-context',
    order: 9,
    label: 'kiro-provider: context pill',
    component: KiroContextPill,
  });
}

export function registerUsagePill(ctx, call) {
  registerInputSlot(ctx, call, {
    id: 'kiro-provider-quota',
    order: 1002,
    label: 'kiro-provider: quota pill',
    component: KiroUsagePill,
  });
}