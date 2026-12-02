// 设置页与会话药丸共用同一份额度投影。百分比是已用比例；不能用单个赠送窗推断账号断供。
const USAGE_PORTAL = 'https://app.kiro.dev/account/usage';
const WINDOW_LABELS = { plan: '套餐额度', overage: '超额用量', trial: '免费试用' };
const windowName = w => w.kind === 'bonus' || (w.kind === 'plan' && w.resourceType && w.resourceType !== 'CREDIT')
  ? w.name : WINDOW_LABELS[w.kind] ?? w.name;
export const QUOTA_STATUS_LABELS = {
  unsupported: '账户页查看', error: '读取失败', 'need-login': '需要登录', stale: '显示上次成功读数',
  empty: '暂无额度数据', recheck: 'CLI 读数已过期，请手动重查', partial: '数据不完整', multiple: '分项查看', other: '仍有其他额度',
  critical: '已用尽', danger: '即将用尽', warn: '用量偏高', good: '有剩余',
};
const STATUS_TONE = { error: 'danger', critical: 'danger', danger: 'danger', warn: 'warn', stale: 'warn', partial: 'warn', other: 'warn', 'need-login': 'warn', good: 'ok' };
const STATUS_ICON = { good: '✓', warn: '!', stale: '!', partial: '!', other: '!', 'need-login': '!', danger: '!', critical: '×', error: '×' };
const remainingTone = used => used >= 100 ? 'danger' : used >= 90 ? 'tight' : used >= 80 ? 'warn' : 'ok';
const usablePct = w => Number.isFinite(w.percent) && w.percent >= 0 && Number.isFinite(w.used) && w.limit > 0;
const leftPct = w => Math.max(0, Math.min(100, 100 - w.percent));
function leftLabel(w) {
  const pct = leftPct(w);
  return pct > 0 && pct < 1 ? '<1%' : pct < 100 && pct > 99 ? '>99%' : `${Math.round(pct)}%`;
}
function visibleWindows(usage, now) {
  // 存量试用快照把到期写在 resetsAt；过期后不再拿来判定剩余。
  if (manualExpired(usage, now)) return [];
  return (usage?.windows ?? []).filter(w => {
    const expiry = w.expiresAt ?? (w.kind === 'trial' ? w.resetsAt : undefined);
    return !Number.isFinite(Date.parse(expiry)) || Date.parse(expiry) > now;
  });
}
const resetDue = (w, now) => w.kind !== 'trial' && Date.parse(w.resetsAt) <= now;
const manualExpired = (usage, now) => usage?.manualOnly && usage.at != null && (usage.stale || now >= usage.at + CLI_USAGE_TTL_MS);
const oauthPending = view => view.mode === 'oauth' && !view.oauthConnected;
const quotaContext = (view, now, rpcError) => ({ oauthMode: view.mode === 'oauth', connected: view.oauthConnected, now, rpcError });

export function quotaStatusView(usage, { oauthMode = false, connected = false, now = Date.now(), rpcError = '' } = {}) {
  const status = (kind, label = QUOTA_STATUS_LABELS[kind]) => ({ kind, label });
  if (!usage?.supported) return status('unsupported');
  if (oauthMode && !connected) return status('need-login');
  if (manualExpired(usage, now)) return status('recheck');
  if (rpcError || usage.error) return usage.at ? status('stale', '读取失败，显示上次成功读数') : status('error');
  const windows = visibleWindows(usage, now);
  if ((usage.stale && usage.at) || windows.some(w => resetDue(w, now))) return status('stale');
  if (usage.partial) return status('partial');
  if (!windows.length) return status('empty');
  if (windows.some(w => !usablePct(w))) return status('partial');
  // 不同资源的百分比不能比较，分项展示；套餐/赠送/试用/超额也不能简单求和（可能重叠）。
  if (new Set(windows.map(w => `${w.resourceType ?? ''}:${w.unit ?? ''}`)).size > 1) return status('multiple');
  const plans = windows.filter(w => w.kind === 'plan');
  if (plans.length > 1) return status('multiple');
  const plan = plans[0];
  const knownRemaining = windows.filter(w => w.percent < 100);
  if (plan?.percent >= 100 && knownRemaining.length) return status('other', '套餐额度已用尽，其他额度仍有剩余');
  if (windows.length > 1 && !plan && knownRemaining.length) return status('multiple');
  // 未知上限的超额不代表断供，也不能称为无限额度。
  if (plan?.percent >= 100 && usage.overageStatus === 'enabled' && !windows.some(w => w.kind === 'overage')) {
    return status('partial', '套餐额度已用尽，超额上限未报告');
  }
  const primary = plan ?? windows[0];
  const kind = primary.percent >= 100 ? 'critical' : primary.percent >= 90 ? 'danger' : primary.percent >= 80 ? 'warn' : 'good';
  return status(kind, `${windows.length > 1 && !knownRemaining.length ? '已报告额度' : windowName(primary)}${QUOTA_STATUS_LABELS[kind]}`);
}

function UsageSummary({ view, now, rpcError = '' }) {
  const usage = view.usage;
  const portal = h('a', { className: 'kiro-button is-sm', href: USAGE_PORTAL, target: '_blank', rel: 'noreferrer' }, '打开 Kiro 账户页');
  if (!usage?.supported) {
    return h(StatusBanner, { tone: 'accent', icon: 'i', title: '在账户页查看额度',
      subtitle: 'CLI API Key 是无交互连接；插件不会改用其他浏览器登录身份查询。请打开与此 Key 对应的账户。', action: portal });
  }
  const status = quotaStatusView(usage, quotaContext(view, now, rpcError));
  // 未登录不展示上个账户的信息；CLI 手动查询失败后也不能假定仍是同一身份。
  if (status.kind === 'need-login') return h(StatusBanner, { tone: 'warn', icon: '!', title: '需要登录', subtitle: '请先在「连接与登录」完成 Kiro 授权。未登录不代表额度为零。' });
  if (status.kind === 'recheck') return h(React.Fragment, null,
    h(StatusBanner, { tone: 'neutral', icon: 'i', title: status.label, subtitle: 'CLI 账户可能已切换。点「刷新额度」或在同一 CLI 环境输入 /usage。', action: portal }),
    (rpcError || usage.error) && h(Notice, { kind: 'warn' }, rpcError || usage.error));
  const windows = visibleWindows(usage, now);
  const source = usage.manualOnly ? 'Kiro CLI（手动查询）' : 'Kiro 账户';
  return h(React.Fragment, null,
    h(StatusBanner, {
      tone: STATUS_TONE[status.kind] ?? 'neutral', icon: STATUS_ICON[status.kind] ?? 'i', title: status.label,
      subtitle: [usage.plan ?? source, usage.user, usage.at ? `上次成功：${formatWhen(usage.at, now)}` : null].filter(Boolean).join(' · '),
    }),
    usage.manualOnly && h('p', { className: 'kiro-muted' }, '仅在手动查询时读取 CLI 的登录账户。切换账号后请重查；也可在相同 KIRO_HOME 的交互会话输入 /usage。'),
    usage.autoRefreshPaused && h(Notice, { kind: 'warn' }, '额度自动刷新已暂停（连续读取失败）。手动刷新成功后恢复。'),
    (rpcError || usage.error) && h(Notice, { kind: 'warn' }, rpcError || usage.error),
    usage.partial && h('p', { className: 'kiro-muted' }, '仅列出已报告的分项。未报告的数值不是零；部分分项可能重叠，购包余额请以账户页为准。'),
    usage.overageStatus && h('p', { className: 'kiro-muted' }, `超额用量：${usage.overageStatus === 'enabled' ? '已启用' : '未启用'}（不代表已产生费用）`),
    usage.resetDate && h('p', { className: 'kiro-muted' }, `账期重置日期：${usage.resetDate}（Kiro 报告）`),
    windows.length === 0
      ? h(EmptyState, { emptyText: usage.at ? 'Kiro 未报告当前可展示的额度窗口。' : '尚无成功读数。可手动查询或在账户页查看。' })
      : h('div', { className: 'kiro-window-list' }, windows.map((w, i) => h(UsageWindow, { key: `${w.kind}-${i}`, w, now }))),
    (usage.manualOnly || usage.partial || usage.error || !windows.length) && h('div', { className: 'kiro-actions' }, portal));
}

function UsageWindow({ w, now }) {
  const name = windowName(w);
  const known = usablePct(w);
  const due = resetDue(w, now);
  const unit = w.unit ? ` ${w.unit}` : '';
  const deadline = w.expiresAt || (w.kind === 'trial' && w.resetsAt)
    ? { at: Date.parse(w.expiresAt ?? w.resetsAt), prefix: '到期：' }
    : w.resetsAt ? { at: Date.parse(w.resetsAt), prefix: '重置：' } : null;
  return h('div', { className: 'kiro-card', 'data-tone': known && !due && w.percent >= 100 ? 'danger' : undefined, 'data-aside': w.aside || undefined },
    h('div', { className: 'kiro-card-head' },
      h('div', null, h('span', { className: 'kiro-card-name' }, name),
        h('div', { className: 'kiro-card-sub' }, `已用 ${formatCredits(w.used)} / 上限 ${formatCredits(w.limit)}${unit}`)),
      known && !due ? h('span', { className: 'kiro-card-pct' }, h('strong', null, leftLabel(w)), h('small', null, '剩余'))
        : h('span', { className: 'kiro-muted' }, due ? '上期读数' : '剩余比例未知')),
    w.totalUsed !== undefined && h('p', { className: 'kiro-muted' }, `该资源周期总用量 ${formatCredits(w.totalUsed)}${unit}（未拆分）`),
    known && !due && h(Meter, { percent: leftPct(w), tone: remainingTone(w.percent), label: `${name} 剩余 ${leftLabel(w)}` }),
    h('div', { className: 'kiro-card-foot' },
      due ? h('span', null, '已到重置时间，等待新读数') : deadline ? h(RelativeDeadline, { ...deadline, now }) : null,
      known && !due && h('span', null, `剩余 ${formatCredits(Math.max(0, w.limit - w.used))}${unit}`)));
}

export function UsagePanel({ state, store }) {
  const { view, busy } = state;
  const usage = view.usage;
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => {
    if (!usage.supported || typeof document === 'undefined') return undefined;
    let timer;
    const deadlines = (usage.windows ?? []).flatMap(w => [w.resetsAt, w.expiresAt]).map(Date.parse).filter(Number.isFinite);
    if (usage.nextRefreshAt) deadlines.push(usage.nextRefreshAt);
    if (usage.manualOnly && usage.at != null) deadlines.push(usage.at + CLI_USAGE_TTL_MS);
    const arm = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      const t = Date.now();
      setNow(t);
      const next = Math.min(...deadlines.filter(n => n > t));
      timer = setTimeout(arm, Math.max(1000, Math.min(60_000, next - t)));
    };
    arm(); document.addEventListener('visibilitychange', arm);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', arm); };
  }, [usage]);
  const needsLogin = oauthPending(view);
  return h(Section, { title: '额度概览', actions: usage.supported && !needsLogin
    ? button(busy.usage ? '查询中…' : '刷新额度', () => void store.refreshUsage(), Boolean(busy.usage) || Boolean(busy.connection), 'sm') : null },
    h(UsageSummary, { view, now, rpcError: state.usageReadError }),
    usage.supported && !needsLogin && h('dl', { className: 'kiro-meta' },
      h('div', null, h('dt', null, '自动刷新'), h('dd', null, usage.manualOnly ? '仅手动查询' : usage.autoRefreshPaused ? '已暂停' : usage.nextRefreshAt > now ? h(RelativeDeadline, { at: usage.nextRefreshAt, now }) : '等待采集')),
      h('div', null, h('dt', null, '来源'), h('dd', null, usage.manualOnly ? 'Kiro CLI · ACP' : 'Kiro 账户接口'))));
}
