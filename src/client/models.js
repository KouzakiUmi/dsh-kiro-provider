// 模型面板：搜索 + 启用计数 + 默认 6 条折叠 + 每模型默认设置编辑器。
// 显示名清理 ID 格式（请求 ID 保留在副行）；倍率只由徽标表达；旧版挂「旧版」标记。
export const sortModelsByEnabled = models => [...models].sort((a, b) => Number(b.enabled) - Number(a.enabled));
export const filterModels = (models, query) => {
  const q = String(query ?? '').trim().toLowerCase();
  return q ? models.filter(m => `${m.id} ${m.name ?? ''} ${readableModelName(m.id, m.name)}`.toLowerCase().includes(q)) : models;
};
const PAGE_SIZE = 6;
const RATE_TONE = { success: 'ok', info: 'accent', warning: 'warn' };
const SUMMARY_LABELS = { auto: '自动', concise: '简明', detailed: '详细' };

export function ModelsPanel({ state, store }) {
  const { view, busy } = state;
  const [query, setQuery] = React.useState('');
  const [expanded, setExpanded] = React.useState(false);
  const logging = LOGIN_ACTIVE.includes(state.login.phase);
  const canFetch = !logging && (view.mode !== 'oauth' || view.oauthConnected);
  const defaults = new Map(view.modelDefaults.map(row => [row.id, row]));
  const sorted = sortModelsByEnabled(view.models);
  const filtered = filterModels(sorted, query);
  const visible = expanded ? filtered : filtered.slice(0, PAGE_SIZE);
  const enabledCount = view.models.filter(m => m.enabled).length;
  const summary = `已启用 ${enabledCount}/${view.models.length} · ${view.catalogAt ? `更新于 ${formatWhen(view.catalogAt)}${view.catalogSource === 'disk' ? ' · 本地快照' : ''}` : '尚未读取模型'}`;

  return h(Section, {
    title: '模型目录', summary,
    actions: canFetch ? h(React.Fragment, null,
      button('恢复推荐', () => void store.restoreRecommended(), Boolean(busy.catalog), 'quiet'),
      button('检测连接', () => void store.detect(), Boolean(busy.catalog)),
      button('刷新模型', () => void store.refresh(), Boolean(busy.catalog), 'primary')) : null,
  },
    h('input', {
      className: 'kiro-search', type: 'search', value: query, placeholder: '搜索模型名称或 ID…',
      'aria-label': '搜索模型', onChange: event => setQuery(event.target.value),
    }),
    view.modelError && h(Notice, { kind: 'warn' }, view.modelError),
    filtered.length === 0
      ? h(EmptyState, { emptyText: query ? '没有匹配的模型。' : '还没有读取到模型。完成登录或保存连接后点击刷新模型。' })
      : h(ListBox, null, visible.map(model => h(ModelRow, {
        key: model.id, mode: view.mode, model, rows: view.models, defaults: defaults.get(model.id), store,
        busy: Boolean(busy[`model:${model.id}`]) || Boolean(busy.catalog),
      }))),
    filtered.length > PAGE_SIZE
      && button(expanded ? '收起' : `展开全部 ${filtered.length} 个模型`, () => setExpanded(value => !value), false, 'quiet'));
}

function ModelRow({ mode, model, rows, defaults, busy, store }) {
  const [open, setOpen] = React.useState(false);
  // 草稿只记录用户编辑的字段。SWR/药丸更新未编辑的字段时直接跟随最新快照，不回填旧值。
  const [draft, setDraft] = React.useState({});
  const change = (field, value, saved) => setDraft(previous => ({ ...previous, [field]: value === saved ? undefined : value }));
  const edits = (field, saved) => draft[field] !== undefined && draft[field] !== saved ? draft[field] : undefined;
  const summaries = reasoningSummaryOptions(mode, model);
  const efforts = model.efforts ?? [];
  const range = model.maxTokenRange;
  const savedEffort = efforts.includes(defaults?.effort) ? defaults.effort : '';
  const savedSummary = summaries.includes(defaults?.summary) ? defaults.summary : '';
  const savedTokens = defaults?.maxTokens ?? 0;
  const savedTier = defaults?.contextTier ?? '';
  const nextEffort = edits('effort', savedEffort);
  const nextSummary = edits('summary', savedSummary);
  // 目录可能在编辑中缩减；不能把消失的档位提交，也不能借此清掉未编辑的值。
  const effort = efforts.length && (nextEffort === '' || efforts.includes(nextEffort)) ? nextEffort : undefined;
  const summary = summaries.length && (nextSummary === '' || summaries.includes(nextSummary)) ? nextSummary : undefined;
  const maxTokens = range ? draft.maxTokens ?? (savedTokens ? String(savedTokens) : '') : '';
  const tokens = maxTokens.trim() === '' ? 0 : Number(maxTokens);
  const tokensValid = Number.isSafeInteger(tokens) && tokens >= 0 && (!tokens || (range && tokens >= range.min && tokens <= range.max));
  const nextTokens = range && draft.maxTokens !== undefined && tokens !== savedTokens ? tokens : undefined;
  const contextTier = edits('contextTier', savedTier);
  const unchanged = [effort, summary, nextTokens, contextTier].every(value => value === undefined);
  const save = async () => {
    await store.saveModelSettings(model.id, effort, nextTokens, contextTier, summary);
    setDraft({}); // 无论成功或回滚，都显示 store 结算后的值。
  };
  const displayName = readableModelName(model.id, model.name);
  const badge = modelRateBadge(model.creditRate);
  const successor = model.legacy ? legacySuccessor(rows, model.id) : null;
  const tags = [
    model.contextWindow ? h(Chip, { key: 'ctx' }, `${formatTokens(model.contextWindow)} 上下文`) : null,
    badge ? h(Chip, { key: 'rate', tone: RATE_TONE[badge.tone], title: `用量倍率 ${badge.multiplier}×；实际扣除的 credits 取决于本次工作量。` }, badge.label) : null,
    model.legacy ? h(Chip, { key: 'legacy', tone: 'warn', title: successor ? `当前目录中有更新世代：${successor}` : '同家族已有更新版本' }, '旧版') : null,
    model.inputModalities?.includes('image') ? h(Chip, { key: 'img' }, '图片') : null,
  ].filter(Boolean);

  return h(Row, {
    name: displayName, tags, meta: model.id, off: !model.enabled,
    switchControl: h(Switch, { checked: model.enabled, disabled: busy, label: `启用 ${displayName}`, onChange: () => void store.toggleModel(model.id, !model.enabled) }),
    moreLabel: '默认设置', expanded: open, onToggle: () => setOpen(value => !value),
    detail: h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
      h('div', { className: 'kiro-detail-grid' },
        h('label', { className: 'kiro-field' }, '上下文容量',
          h('select', { className: 'kiro-select', value: contextTier ?? savedTier, disabled: busy || !model.contextWindow, onChange: event => change('contextTier', event.target.value, savedTier) },
            h('option', { value: '' }, `默认${model.contextWindow ? `（${formatTokens(model.contextWindow)}）` : ''}`),
            contextTierOptions(model.contextWindow ?? 0).map(id => h('option', { key: id, value: id }, formatTokens(CONTEXT_TIERS[id]))))),
        efforts.length
          ? h('label', { className: 'kiro-field' }, '默认思考档位',
            h('select', { className: 'kiro-select', value: effort ?? savedEffort, disabled: busy, onChange: event => change('effort', event.target.value, savedEffort) },
              h('option', { value: '' }, '未设置'),
              efforts.map(id => h('option', { key: id, value: id }, EFFORT_LABELS[id] ?? id))))
          : h('div', { className: 'kiro-field' }, '默认思考档位', h('span', { className: 'kiro-muted' }, '未提供可选档位')),
        summaries.length > 0 && h('label', { className: 'kiro-field' }, '默认推理摘要',
          h('select', { className: 'kiro-select', value: summary ?? savedSummary, disabled: busy, onChange: event => change('summary', event.target.value, savedSummary) },
            h('option', { value: '' }, '未设置（不发送）'),
            summaries.map(id => h('option', { key: id, value: id }, SUMMARY_LABELS[id])))),
        h('label', { className: 'kiro-field' }, '默认输出上限',
          h('input', {
            className: 'kiro-input', type: 'number', inputMode: 'numeric', value: maxTokens, disabled: busy || !range,
            min: range?.min, max: range?.max, placeholder: range ? `${range.min}–${range.max}，留空不设` : '未公布范围',
            onChange: event => change('maxTokens', event.target.value, savedTokens ? String(savedTokens) : ''),
          }))),
      summaries.length > 0 && h('span', { className: 'kiro-muted' }, '摘要形式不改变思考深度，也不保证模型会返回可见摘要。'),
      h('div', { className: 'kiro-actions', style: { justifyContent: 'space-between' } },
        h('span', { className: 'kiro-muted' }, '默认参数仅在未显式指定时生效；上下文容量仅影响 DSH 压缩预算。'),
        button('保存默认设置', () => void save(), busy || unchanged || !tokensValid, 'primary'))),
  });
}