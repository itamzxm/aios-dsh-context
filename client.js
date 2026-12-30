window.__ModuleLoader__.load({
  id: 'aios-dsh-context',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useState } = React;

    const NS = 'aiosContext';
    const ROUTE = '/dsh-aios-context';
    const STYLE_ID = 'aios-context-styles';

    // Copy is deliberately factual: every hint answers "what would I lose by
    // turning this off", because that is the decision the switch asks for.
    const DICT = {
      zh: {
        nav: '上下文插件',
        title: '上下文插件功能开关',
        subtitle: '这里显示当前宿主的运行情况。更改执行工具后需重启宿主。',
        sectionTitle: '上下文插件（功能开关）',
        sectionSubtitle: '与「设置 → 上下文插件」共用同一组开关。',
        loading: '正在读取插件状态…',
        loadError: '无法读取插件状态',
        retry: '重试',
        statusTitle: '运行状态',
        statusPolicy: '策略层',
        statusPolicyOn: '已挂载',
        statusPolicyOff: '未挂载',
        statusBuild: '构建',
        statusVersion: '版本',
        hintUsage: '历史工具',
        trimUsage: '立即清理（本次挂载）',
        trimCounts: '调用 {calls} 次 · 已清理 {trimmed} 次 · 跳过 {skipped} 次',
        lastCleanup: '最近一次清理（所有会话）',
        noCleanup: '本次挂载后尚无成功清理记录',
        cleanupChange: '{scope} · 本地估算 {before} → {after} token，减少 {delta}',
        prune: '自动删减 · 请求投影',
        summary: '摘要 · 替换片段',
        trim: '立即清理 · 可见消息',
        unknown: '未观察',
        statusValues: '开关存储',
        statusCapabilities: '宿主能力',
        capBuild: '请求改写',
        capPost: '工具回执',
        capRecovery: '最近一步补读能力',
        capYes: '有',
        capNo: '无',
        statusFastsh: 'fastsh 执行层',
        fastshFound: '已找到二进制',
        fastshMissing: '未找到二进制',
        fastshMounted: '挂载状态',
        fastshMountValue: '已挂载 fastsh_run / fastsh_script / fastsh_batch / fastsh_session',
        fastshNotMounted: '未挂载',
        fastshPath: '路径',
        fastshVersion: '版本',
        fastshReplace: '官方 pwsh',
        fastshReplaceValue: '已被 fastsh 顶替',
        fastshNoReplace: '两套并存（fastsh 与官方 pwsh）',
        fastshSearched: '解析器找过这些位置',
        cfgUnavailable: '当前宿主没有读到配置 schema，开关只读；下面的状态仍然有效。',
        writableNo: '本 profile 不接受写入，开关只读。',
        groupExec: '执行层',
        groupContext: '上下文与回执',
        on: '开',
        off: '关',
        liveBadge: '改完立即生效',
        restartBadge: '需重启宿主',
        save: '保存',
        saving: '保存中…',
        discard: '放弃修改',
        unsaved: '有未保存的修改',
        savedOkPlugin: '已保存到插件存储。重启后仍保留。',
        savedOkProfile: '已写入 profile 补丁。',
        storedInPlugin: '插件存储',
        storedInProfile: 'profile 补丁',
        conflict: '配置已在别处修改，请重新加载后再改。',
        reload: '重新加载',
        needRestart: '标记「需重启宿主」的开关在重启后生效。',
        budgetLabel: '长回执预览门槛',
        budgetHint: '默认 24576 B，上限 {max} B。调低后更早显示预览，调高后保留更多原文。行数门槛不变。',
        budgetValue: '{value} B',
        // switches
        'fastsh.name': '内置 fastsh 执行层',
        'fastsh.hint': '默认开启，可在本机执行命令和多行 Python 或 Node.js 脚本。脚本需要本机安装相应解释器。需要官方 pwsh 沙箱时，请关闭此项并重启 DSH。',
        'fastsh.replacePwsh.name': '遮蔽官方 pwsh',
        'fastsh.replacePwsh.hint': '默认开启。fastsh 生效时隐藏官方 pwsh、pwsh_persistent 及其提示。关闭后两套工具并存。',
        'readDedup.name': '重复读去重',
        'readDedup.hint': '只处理直接调用的 read。文件未变化、所需内容在上下文中仍完整可见时，重复读取返回指引。run_code 内部读取由后台历史整理处理。',
        'epochDrain.name': '历史地板与分级排空',
        'epochDrain.hint': '上下文涨到阈值后把旧快照折叠成占位、把长回执换成可补读的指针。关掉后历史不主动清理，上下文涨得快，更早触发压缩；已经折叠过的部分不会还原。',
        'pathGroups.name': '路径分组折叠',
        'pathGroups.hint': 'glob / grep 的长路径列表按父目录归并。关掉后原样展开：看着更直观，但同样的结果要多花不少 token。',
        'meter.name': '上下文清理提醒',
        'meter.hint': '只在提醒 AI 清理上下文时附上用量。AI 可以跳过，提醒本身不会删除内容。',
        'meterStartPercent.name': '首次提醒',
        'meterGrowthPercent.name': '增长间隔',
        'meterDeepPercent.name': '深入检查',
        'meterOnPhase.name': '任务阶段变化时也提醒',
        'meterOnPhase.hint': '达到首次提醒门槛后，进入执行、验证等新阶段时，不必等到下个增长间隔。',
        'meter.plan': '占用达到 {start}% 时首次提醒。此后每累计新增窗口容量的 {growth}% 再提醒，减少的用量不抵扣。达到 {deep}% 时提醒深入检查。',
        'meter.range': '请填写 1 到 100 之间的整数。',
        'meter.order': '首次提醒的占比必须低于深入检查的占比。',
        'meter.invalid': '已有提醒设置无效，当前显示的是生效值。请检查以下设置：{fields}。',
        'meter.noTools': '请开启「立即清理」或「历史编辑与会话便签」，否则不会发送提醒。',
        'selfManagedContext.name': '自管上下文（立即清理）',
        'selfManagedContext.hint': '允许 AI 请求现在清理一次，由插件决定可清理的内容。默认开启。这个开关只控制立即清理，历史工具有独立开关。',
        'receiptHints.name': '历史编辑与会话便签',
        'receiptHints.hint': 'AI 可隐藏、摘要或恢复历史，原文保留。后续请求可自动带上本会话最新便签，直至清空。关闭后停用历史工具，已有隐藏和摘要暂不应用，便签暂不显示。旧记录中的保留标记仍提供保护。',
      },
      en: {
        nav: 'Context plugin',
        title: 'Context plugin switches',
        subtitle: 'Review this host’s activity. Restart the host after changing execution tools.',
        sectionTitle: 'Context plugin (feature switches)',
        sectionSubtitle: 'Shares these switches with Settings → Context plugin.',
        loading: 'Reading plugin state…',
        loadError: 'Unable to read plugin state',
        retry: 'Retry',
        statusTitle: 'Runtime status',
        statusPolicy: 'Policy layer',
        statusPolicyOn: 'Mounted',
        statusPolicyOff: 'Not mounted',
        statusBuild: 'Build',
        statusVersion: 'Version',
        hintUsage: 'History tool',
        trimUsage: 'Immediate trims since mount',
        trimCounts: 'Calls {calls} · Cleaned {trimmed} · Skipped {skipped}',
        lastCleanup: 'Last cleanup across sessions',
        noCleanup: 'No successful cleanup recorded since mount',
        cleanupChange: '{scope} · local estimate {before} → {after} tokens ({delta} fewer)',
        prune: 'Automatic pruning · projected request',
        summary: 'Summary · replaced segment',
        trim: 'Immediate trim · visible messages',
        unknown: 'Not observed',
        statusValues: 'Switch store',
        statusCapabilities: 'Host capabilities',
        capBuild: 'Request rewrite',
        capPost: 'Tool receipts',
        capRecovery: 'Recovery at last step',
        capYes: 'yes',
        capNo: 'no',
        statusFastsh: 'fastsh execution layer',
        fastshFound: 'Binary found',
        fastshMissing: 'Binary not found',
        fastshMounted: 'Mount state',
        fastshMountValue: 'fastsh_run / fastsh_script / fastsh_batch / fastsh_session mounted',
        fastshNotMounted: 'Not mounted',
        fastshPath: 'Path',
        fastshVersion: 'Version',
        fastshReplace: 'Official pwsh',
        fastshReplaceValue: 'replaced by fastsh',
        fastshNoReplace: 'both available (fastsh and official pwsh)',
        fastshSearched: 'Locations the resolver tried',
        cfgUnavailable: 'This host did not resolve the config schema, so the switches are read-only; the status below is still real.',
        writableNo: 'This profile does not accept writes; the switches are read-only.',
        groupExec: 'Execution layer',
        groupContext: 'Context & receipts',
        on: 'On',
        off: 'Off',
        liveBadge: 'applies immediately',
        restartBadge: 'needs host restart',
        save: 'Save',
        saving: 'Saving…',
        discard: 'Discard',
        unsaved: 'Unsaved changes',
        savedOkPlugin: 'Saved in the plugin store. Changes persist across restarts.',
        savedOkProfile: 'Saved in the profile patch.',
        storedInPlugin: 'plugin store',
        storedInProfile: 'profile patch',
        conflict: 'Configuration changed elsewhere. Reload before editing again.',
        reload: 'Reload',
        needRestart: 'Switches marked “needs host restart” apply after the host restarts.',
        budgetLabel: 'Long output preview threshold',
        budgetHint: 'Default 24576 B, maximum {max} B. Lower it to show previews sooner or raise it to keep more text. Line thresholds stay the same.',
        budgetValue: '{value} B',
        'fastsh.name': 'Built-in fastsh executor',
        'fastsh.hint': 'On by default. Runs commands and multiline Python or Node.js scripts locally. Scripts require the corresponding runtime. To use the official pwsh sandbox, turn this off and restart DSH.',
        'fastsh.replacePwsh.name': 'Shadow the official pwsh',
        'fastsh.replacePwsh.hint': 'On by default. Hides the official pwsh and pwsh_persistent tools and their prompts while fastsh is active. Turn off to keep both sets of tools available.',
        'readDedup.name': 'Duplicate read dedup',
        'readDedup.hint': 'Direct read calls return a pointer only when the file is unchanged and all requested lines are still visible. Background history cleanup handles reads within run_code.',
        'epochDrain.name': 'History floor & staged drain',
        'epochDrain.hint': 'Once the context passes its threshold, old snapshots fold into placeholders and long receipts become recoverable pointers. Turned off, history is not pruned proactively: the context grows faster and compaction arrives sooner. Anything already folded stays folded.',
        'pathGroups.name': 'Path grouping',
        'pathGroups.hint': 'Long glob / grep path lists are merged by parent directory. Turned off, they render as-is: easier to eyeball, but the same result costs noticeably more tokens.',
        'meter.name': 'Context cleanup reminders',
        'meter.hint': 'When a cleanup tool is available, the model gets usage details only with cleanup reminders. It can skip cleanup. Reminders never delete content.',
        'meterStartPercent.name': 'First reminder',
        'meterGrowthPercent.name': 'Growth interval',
        'meterDeepPercent.name': 'Deep review',
        'meterOnPhase.name': 'Also remind at phase changes',
        'meterOnPhase.hint': 'After the first threshold, entering a new phase such as testing can trigger a reminder before the next growth interval.',
        'meter.plan': 'First remind at {start}% usage. Remind again for every {growth}% of the window added. Decreases do not offset growth. Request a deeper review at {deep}%.',
        'meter.range': 'Enter a whole number from 1 to 100.',
        'meter.order': 'The first reminder must be below the deep review threshold.',
        'meter.invalid': 'Showing effective values. Check these invalid saved settings: {fields}.',
        'meter.noTools': 'Enable Trim now or History edits and session notes to receive reminders.',
        'selfManagedContext.name': 'Self-managed context (trim now)',
        'selfManagedContext.hint': 'Lets the model request an immediate trim. The plugin decides what can be removed. On by default. History tools have a separate switch.',
        'receiptHints.name': 'History edits and session notes',
        'receiptHints.hint': 'The model can hide, summarize or restore history without changing originals. Requests include the latest session note when safe. Turning this off disables the history tool, pauses edits and hides notes. Historical keep marks still protect receipts.',
      },
    };

    let RT = {
      t: (key, vars) => formatTemplate(DICT.zh[key] || key, vars),
      locale: null,
    };

    function formatTemplate(str, vars) {
      if (!vars) return str;
      return String(str).replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : '{' + k + '}'));
    }

    function useLocaleTick() {
      const [, bump] = useState(0);
      useEffect(() => {
        const locale = RT.locale;
        if (!locale || typeof locale.subscribe !== 'function') return undefined;
        return locale.subscribe(() => bump((n) => n + 1));
      }, []);
    }

    async function request(endpoint, payload) {
      const res = await fetch(ROUTE + endpoint, payload ? {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      } : { cache: 'no-store' });
      const data = await res.json();
      if (res.ok && data.ok) return data;
      const error = new Error(data && data.message ? data.message : 'HTTP ' + res.status);
      error.code = data && data.code;
      throw error;
    }

    function meterError(spec, draft) {
      const fields = spec.filter(item => item.dependsOn === 'meter' && item.kind === 'number');
      const invalid = fields.filter(({ id, min, max }) =>
        !Number.isInteger(draft[id]) || draft[id] < min || draft[id] > max);
      if (invalid.length) return { text: 'meter.range', ids: invalid.map(item => item.id) };
      if (draft.meterStartPercent >= draft.meterDeepPercent) {
        return { text: 'meter.order', ids: ['meterStartPercent', 'meterDeepPercent'] };
      }
    }

    const store = {
      state: null,
      error: null,
      draft: {},
      busy: false,
      notice: null,
      listeners: new Set(),
      inflight: null,

      isDirty() {
        if (!store.state) return false;
        return Object.keys(store.draft).some(id => store.draft[id] !== store.state.values[id]);
      },

      snapshot() {
        return {
          state: store.state, error: store.error, busy: store.busy, notice: store.notice,
          dirty: store.isDirty(), draft: { ...store.draft },
        };
      },

      emit() {
        const snap = store.snapshot();
        for (const listener of store.listeners) listener(snap);
      },

      adopt(data) {
        const sameValues = store.state
          && Object.keys(data.values).every(id => store.state.values[id] === data.values[id]);
        store.state = data;
        if (!sameValues) store.draft = { ...data.values };
        store.error = null;
      },

      patch(id, value) {
        if (store.busy) return;
        if (id === 'meter' && !value) {
          // A disabled field must never leave Save blocked by an incomplete edit.
          const resetInvalid = () => {
            const error = meterError(store.state.spec, store.draft);
            for (const key of error?.ids ?? []) store.draft[key] = store.state.values[key];
            return error?.text;
          };
          // Restoring an empty start or deep input can reveal a pair conflict.
          if (resetInvalid() === 'meter.range') resetInvalid();
        }
        store.draft[id] = value;
        store.notice = null;
        store.emit();
      },

      discard() {
        if (!store.state) return;
        store.draft = { ...store.state.values };
        store.notice = null;
        store.emit();
      },

      async refresh() {
        if (store.inflight) return store.inflight;
        const previous = store.state;
        store.inflight = request('/state').then(data => {
          if (!store.busy && store.state === previous) store.adopt(data);
        }).catch(error => {
          store.error = String(error && error.message ? error.message : error);
        }).finally(() => {
          store.inflight = null;
          store.emit();
        });
        return store.inflight;
      },

      async save() {
        if (store.busy || !store.state || !store.isDirty()) return;
        if (meterError(store.state.spec, store.draft)) return;
        const patch = {};
        for (const [id, value] of Object.entries(store.draft)) {
          if (store.state.values[id] !== value) patch[id] = value;
        }
        if (!Object.keys(patch).length) return;
        store.busy = true;
        store.notice = null;
        store.emit();
        try {
          const data = await request('/switches', { patch });
          store.state = data;
          store.draft = { ...data.values };
          store.notice = {
            kind: 'ok',
            text: data.savedTo === 'plugin' || data.profileError ? 'savedOkPlugin' : 'savedOkProfile',
            restart: data.restartRequired ?? data.spec.some(item => item.scope === 'restart' && item.id in patch),
          };
        } catch (error) {
          const conflict = error.code === 'settings/conflict' || error.code === 'SETTINGS_CONFLICT';
          store.notice = conflict
            ? { kind: 'err', text: 'conflict', retry: true }
            : { kind: 'err', message: String(error && error.message ? error.message : error) };
        } finally {
          store.busy = false;
          store.emit();
        }
      },

      subscribe(listener) {
        store.listeners.add(listener);
        if (store.listeners.size === 1) void store.refresh();
        listener(store.snapshot());
        return () => store.listeners.delete(listener);
      },
    };

    function useStore() {
      const [snap, setSnap] = useState(() => store.snapshot());
      useEffect(() => store.subscribe(setSnap), []);
      return snap;
    }

    function SwitchControl({ checked, label, disabled, onChange }) {
      return h('button', {
        type: 'button', role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': label,
        className: 'aios-switch' + (checked ? ' is-on' : ''),
        disabled: Boolean(disabled),
        onClick: onChange,
      }, h('span', { className: 'aios-switch-knob' }));
    }

    function ToggleRow({ title, hint, checked, disabled, onChange, badge }) {
      const t = RT.t;
      return h('div', { className: 'aios-toggle-row' },
        h('div', { className: 'aios-toggle-text' },
          h('div', { className: 'aios-toggle-label' },
            h('span', { className: 'aios-toggle-name' }, title),
            badge ? h('span', { className: 'aios-badge' + (badge.kind ? ' is-' + badge.kind : '') }, badge.label) : null,
          ),
          h('div', { className: 'aios-toggle-hint' }, hint),
        ),
        h(SwitchControl, { checked, label: title, disabled, onChange }),
      );
    }

    function ReminderOptions({ items, draft, disabled, error, invalidSettings }) {
      const t = RT.t;
      const fields = items.filter(item => item.kind === 'number');
      const phase = items.find(item => item.id === 'meterOnPhase');
      return h('div', { className: 'aios-reminders', role: 'group', 'aria-label': t('meter.name') },
        h('div', { className: 'aios-reminder-fields' }, fields.map(item => {
          const title = t(item.id + '.name');
          return h('label', { key: item.id },
            h('span', null, title),
            h('span', { className: 'aios-percent' },
              h('input', {
                type: 'number', inputMode: 'numeric', required: true, disabled,
                min: item.min, max: item.max, step: item.step, value: draft[item.id],
                'aria-label': title, 'aria-invalid': Boolean(error?.ids.includes(item.id)),
                onChange: event => store.patch(item.id, event.target.value === '' ? '' : event.target.valueAsNumber),
              }),
              h('span', null, item.unit),
            ),
          );
        })),
        error ? h('div', { className: 'aios-meter-error', role: 'alert' }, t(error.text))
          : h('div', { className: 'aios-toggle-hint', 'aria-live': 'polite' }, formatTemplate(t('meter.plan'), {
            start: draft.meterStartPercent, growth: draft.meterGrowthPercent, deep: draft.meterDeepPercent,
          })),
        phase ? h(ToggleRow, {
          title: t(phase.id + '.name'), hint: t(phase.id + '.hint'), checked: draft[phase.id], disabled,
          onChange: () => store.patch(phase.id, !draft[phase.id]),
        }) : null,
        invalidSettings?.length ? h('div', { className: 'aios-meter-error', role: 'status' },
          formatTemplate(t('meter.invalid'), { fields: invalidSettings.map(id => t(id + '.name')).join(', ') })) : null,
        !draft.receiptHints && !draft.selfManagedContext ?
          h('div', { className: 'aios-meter-error', role: 'status' }, t('meter.noTools')) : null,
      );
    }

    function StatusBlock({ state }) {
      const t = RT.t;
      const runtime = state.runtime || {};
      const fastsh = runtime.fastsh || {};
      const hints = runtime.receiptHints;
      const trim = runtime.selfManagedContext;
      const cleanup = runtime.lastCleanup;
      const counts = (tool, key) => tool?.registered
        ? t(tool.enabled ? 'on' : 'off') + ' · ' + formatTemplate(t(key), tool) : t('statusPolicyOff');
      const caps = runtime.capabilities || {};
      const rows = [
        [t('statusPolicy'), runtime.policyActive ? t('statusPolicyOn') : t('statusPolicyOff'),
          runtime.policyActive ? 'ok' : 'warn'],
        [t('statusBuild'), state.activeBuild || '—', ''],
        [t('statusVersion'), state.version || '—', ''],
        [t('lastCleanup'), cleanup ? formatTemplate(t('cleanupChange'), {
          scope: t(cleanup.kind), before: cleanup.before, after: cleanup.after, delta: cleanup.before - cleanup.after,
        }) : t('noCleanup'), ''],
        [t('hintUsage'), hints?.registered ? t(hints.enabled ? 'on' : 'off') : t('statusPolicyOff'), ''],
        [t('trimUsage'), counts(trim, 'trimCounts'), ''],
        // Where the values actually come from: ids listed in `overridden` are
        // read from the plugin store, everything else from the profile config.
        [t('statusValues'), (state.overridden && state.overridden.length
          ? t('storedInPlugin') + '（' + state.overridden.join(', ') + '）'
          : t('storedInProfile')), ''],
        [t('statusCapabilities'),
          [t('capBuild') + ' ' + (caps.buildRequest ? t('capYes') : t('capNo')),
           t('capPost') + ' ' + (caps.postExecute ? t('capYes') : t('capNo')),
           t('capRecovery') + ' ' + t(caps.nativeRecovery == null ? 'unknown' : caps.nativeRecovery ? 'capYes' : 'capNo')].join(' · '),
          caps.buildRequest && caps.postExecute && caps.nativeRecovery !== false ? 'ok' : 'warn'],
      ];
      const fastshRows = fastsh.reason === 'disabled' ? [[t('statusFastsh'), t('off'), '']] : [
        [t('statusFastsh'),
          fastsh.binaryPath ? t('fastshFound') : t('fastshMissing'),
          fastsh.binaryPath ? 'ok' : 'warn'],
        fastsh.binaryPath ? [t('fastshPath'), fastsh.binaryPath, ''] : null,
        fastsh.version ? [t('fastshVersion'), fastsh.version, ''] : null,
        [t('fastshMounted'), fastsh.mounted ? t('fastshMountValue') : t('fastshNotMounted') + (fastsh.reason ? '（' + fastsh.reason + '）' : ''),
          fastsh.mounted ? 'ok' : 'warn'],
        fastsh.mounted ? [t('fastshReplace'), fastsh.replacePwsh ? t('fastshReplaceValue') : t('fastshNoReplace'), ''] : null,
      ].filter(Boolean);
      return h('section', { className: 'aios-status' },
        h('div', { className: 'aios-status-title' }, t('statusTitle')),
        h('dl', { className: 'aios-status-grid' },
          [...rows, ...fastshRows].map(([label, value, tone], index) => h(React.Fragment, { key: index },
            h('dt', null, label),
            h('dd', { className: tone ? 'is-' + tone : undefined }, value),
          )),
        ),
        !fastsh.binaryPath && Array.isArray(fastsh.searched) ? h('div', { className: 'aios-status-note' },
          h('div', { className: 'aios-status-note-label' }, t('fastshSearched')),
          h('ul', { className: 'aios-status-list' }, fastsh.searched.map((item, index) => h('li', { key: index }, item))),
        ) : null,
        runtime.agentLoopUnavailableReason
          ? h('div', { className: 'aios-status-note' }, runtime.agentLoopUnavailableReason) : null,
      );
    }

    function SwitchesPage({ embedded = false }) {
      useLocaleTick();
      const t = RT.t;
      const snap = useStore();
      const data = snap.state;
      if (!data && !snap.error) return h('div', { className: 'aios-loading' }, t('loading'));
      if (!data) return h('div', { className: 'aios-notice is-err' },
        h('span', null, t('loadError') + '：' + snap.error),
        h('button', { type: 'button', className: 'aios-btn aios-btn-sm', onClick: () => store.refresh() }, t('retry')),
      );
      const disabled = !data.writable || snap.busy;
      const reminderError = meterError(data.spec, snap.draft);
      const groups = [
        ['context', t('groupContext')],
        ['exec', t('groupExec')],
      ];
      const notice = snap.notice;
      return h('div', { className: 'aios-root' + (embedded ? ' is-embedded' : '') },
        h('header', { className: 'aios-head' },
          h(embedded ? 'h3' : 'h2', { className: embedded ? 'aios-sec-heading' : 'aios-title' },
            t(embedded ? 'sectionTitle' : 'title')),
          h('p', { className: 'aios-sub' }, t(embedded ? 'sectionSubtitle' : 'subtitle')),
        ),
        !data.writable ? h('div', { className: 'aios-notice' },
          h('span', null, data.configAvailable ? t('writableNo') : t('cfgUnavailable')),
        ) : null,
        h(StatusBlock, { state: data }),
        groups.map(([group, label]) => {
          const items = data.spec.filter(item => item.group === group).sort((a, b) => a.order - b.order);
          const reminders = items.filter(item => item.dependsOn === 'meter');
          if (!items.length) return null;
          return h('section', { key: group, className: 'aios-group' },
            h('div', { className: 'aios-group-title' }, label),
            h('div', { className: 'aios-card' },
              items.filter(item => item.dependsOn !== 'meter').map(item => {
                const badge = { label: t(item.scope === 'restart' ? 'restartBadge' : 'liveBadge'),
                  kind: item.scope };
                if (item.kind === 'number') {
                  const value = snap.draft[item.id];
                  return h('div', { key: item.id, className: 'aios-toggle-row' },
                    h('div', { className: 'aios-toggle-text' },
                      h('div', { className: 'aios-toggle-label' },
                        h('span', { className: 'aios-toggle-name' }, t('budgetLabel')),
                        h('span', { className: 'aios-badge is-live' }, badge.label)),
                      h('div', { className: 'aios-toggle-hint' },
                        // locale.bind() takes no interpolation vars, so format here.
                        formatTemplate(t('budgetHint'), { value: value, max: item.max })),
                      h('div', { className: 'aios-range-row' },
                        h('output', { className: 'aios-range-value' }, formatTemplate(t('budgetValue'), { value })),
                        h('input', {
                          type: 'range', className: 'aios-range',
                          min: item.min, max: item.max, step: item.step,
                          value: Number(value), disabled,
                          'aria-label': t('budgetLabel'),
                          onChange: event => store.patch(item.id, Number(event.target.value)),
                        }),
                      ),
                    ),
                  );
                }
                const row = h(ToggleRow, {
                  key: item.id,
                  title: t(item.id + '.name'),
                  hint: t(item.id + '.hint'),
                  checked: Boolean(snap.draft[item.id]),
                  disabled: disabled || Boolean(item.dependsOn && !snap.draft[item.dependsOn]),
                  badge,
                  onChange: () => store.patch(item.id, !snap.draft[item.id]),
                });
                if (item.id !== 'meter' || !reminders.length) return row;
                return h('div', { key: item.id, className: 'aios-reminder-section' }, row,
                  snap.draft.meter ? h(ReminderOptions, { items: reminders, draft: snap.draft, disabled,
                    error: reminderError, invalidSettings: data.invalidSettings }) : null);
              }),
            ),
          );
        }),
        notice ? h('div', { className: 'aios-notice ' + (notice.kind === 'ok' ? 'is-ok' : 'is-err'), role: 'status' },
          h('span', null, notice.message || t(notice.text), notice.restart ? ' ' + t('needRestart') : null),
          notice.retry ? h('button', {
            type: 'button', className: 'aios-btn aios-btn-sm', onClick: () => store.refresh(),
          }, t('reload')) : null,
        ) : null,
        h('div', { className: 'aios-actions' },
          h('span', { className: 'aios-unsaved' }, snap.dirty ? t('unsaved') : ''),
          h('button', {
            type: 'button', className: 'aios-btn', disabled: snap.busy || !snap.dirty,
            onClick: () => store.discard(),
          }, t('discard')),
          h('button', {
            type: 'button', className: 'aios-btn aios-btn-primary',
            disabled: Boolean(snap.busy || !snap.dirty || !data.writable || reminderError),
            onClick: () => store.save(),
          }, t(snap.busy ? 'saving' : 'save')),
        ),
        data.spec.some(item => item.scope === 'restart' && snap.draft[item.id] !== data.values[item.id])
          ? h('p', { className: 'aios-sub' }, t('needRestart')) : null,
      );
    }

    function PluginsDetailSection(props) {
      const subject = props && props.subject;
      // Only the context plugin's own row carries this section. Anything else
      // returns null so the page does not appear under unrelated plugins.
      if (!subject || subject.kind !== 'item' || subject.id !== 'aios-context-policy') return null;
      return h('section', { className: 'aios-plugin-section' }, h(SwitchesPage, { embedded: true }));
    }

    function SettingsPage() {
      return h(SwitchesPage, { embedded: false });
    }

    const CSS = `
.aios-root{display:flex;flex-direction:column;gap:14px;color:var(--dsw-alias-label-primary);font-family:inherit}
.aios-root.is-embedded{margin-top:8px}
.aios-plugin-section{margin-top:20px;padding-top:18px;border-top:1px solid var(--dsw-alias-border-l2)}
.aios-head{display:flex;flex-direction:column;gap:4px}
.aios-title{margin:0;font-size:18px;font-weight:600;line-height:1.3}
.aios-sec-heading{margin:0;font-size:15px;font-weight:600;line-height:1.35}
.aios-sub{margin:0;font-size:12.5px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
.aios-loading{padding:20px 0;font-size:13px;color:var(--dsw-alias-label-secondary)}
.aios-card{border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-card-fill);padding:4px 14px}
.aios-toggle-row{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;padding:11px 0}
.aios-toggle-text{min-width:0}
.aios-toggle-label{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:500;line-height:1.4;flex-wrap:wrap}
.aios-toggle-name{min-width:0}
.aios-range-row{display:flex;align-items:center;gap:10px;margin-top:7px}
.aios-range-value{min-width:88px;font-size:11.5px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}
.aios-toggle-hint{margin-top:3px;font-size:11.5px;line-height:1.45;color:var(--dsw-alias-label-secondary)}
.aios-badge{font-size:10.5px;font-weight:500;line-height:1;padding:3px 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-base)}
.aios-badge.is-live{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 40%,transparent)}
.aios-badge.is-restart{color:var(--dsw-alias-state-warn-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 42%,transparent)}
.aios-switch{position:relative;flex:none;width:38px;height:22px;padding:0;border-radius:999px;border:1px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-3);cursor:pointer;transition:background .15s,border-color .15s}
.aios-switch:disabled{opacity:.5;cursor:default}
.aios-switch-knob{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-switch-thumb);box-shadow:0 1px 2px rgba(0,0,0,.22);transition:transform .15s,background .15s}
.aios-switch.is-on{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary)}
.aios-switch.is-on .aios-switch-knob{transform:translateX(16px);background:var(--dsw-alias-label-on-color)}
.aios-range{flex:none;width:160px}
.aios-reminders{padding:12px 14px;margin:0 0 5px;border-radius:9px;background:var(--dsw-alias-bg-layer-3);font-size:12px}
.aios-reminder-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,120px),1fr));gap:12px;margin-bottom:9px}
.aios-reminder-fields label{display:flex;flex-direction:column;gap:5px;min-width:0}
.aios-percent{display:flex;align-items:center;gap:4px;padding:0 10px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l3);border-radius:7px;color:var(--dsw-alias-label-secondary)}
.aios-percent:focus-within{border-color:var(--dsw-alias-state-business-primary)}
.aios-percent:has([aria-invalid=true]){border-color:var(--dsw-alias-state-error-primary)}
.aios-percent input{min-width:0;width:100%;height:32px;border:0;background:transparent;outline:none;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;font-variant-numeric:tabular-nums}
.aios-reminders .aios-toggle-row{padding:10px 0 0}
.aios-meter-error{margin-top:6px;color:var(--dsw-alias-state-error-primary);line-height:1.5}
.aios-group{display:flex;flex-direction:column;gap:8px}
.aios-group-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary);letter-spacing:.01em}
.aios-status{border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-card-fill);padding:11px 14px;display:flex;flex-direction:column;gap:8px}
.aios-status-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.aios-status-grid{display:grid;grid-template-columns:minmax(96px,max-content) 1fr;gap:4px 14px;margin:0;font-size:12px}
.aios-status-grid dt{color:var(--dsw-alias-label-secondary)}
.aios-status-grid dd{margin:0;word-break:break-all}
.aios-status-grid dd.is-ok{color:var(--dsw-alias-state-success-primary)}
.aios-status-grid dd.is-warn{color:var(--dsw-alias-state-warn-primary)}
.aios-status-note{font-size:11.5px;line-height:1.45;color:var(--dsw-alias-label-secondary);display:flex;flex-direction:column;gap:3px}
.aios-status-note-label{font-weight:500}
.aios-status-list{margin:0;padding-left:16px}
.aios-actions{display:flex;align-items:center;gap:8px;padding-top:4px}
.aios-unsaved{margin-right:auto;font-size:12px;color:var(--dsw-alias-state-warn-primary)}
.aios-btn{display:inline-flex;align-items:center;justify-content:center;height:32px;padding:0 13px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;font-weight:500;cursor:pointer}
.aios-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l4)}
.aios-btn:disabled{opacity:.48;cursor:default}
.aios-btn-sm{height:26px;padding:0 10px;font-size:12px}
.aios-btn-primary{background:var(--dsw-alias-button-primary-fill);border-color:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}
.aios-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover);border-color:var(--dsw-alias-button-primary-hover)}
.aios-notice{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 12px;border-radius:9px;font-size:12px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-card-fill)}
.aios-notice.is-err{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);color:var(--dsw-alias-state-error-primary)}
.aios-notice.is-ok{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,transparent);color:var(--dsw-alias-state-success-primary)}
`;

    function apply(ctx) {
      const locale = ctx.locale;
      RT = { t: locale.bind(NS), locale };

      ctx.effect(() => {
        const tag = document.createElement('style');
        tag.dataset.aiosStyle = STYLE_ID;
        tag.textContent = CSS;
        document.head.append(tag);
        return () => tag.remove();
      }, 'aios-dsh-context: styles');

      ctx.effect(() => locale.register(NS, 'zh', DICT.zh), 'aios-dsh-context: zh');
      ctx.effect(() => locale.register(NS, 'en', DICT.en), 'aios-dsh-context: en');

      // A write from another surface (or from the generated form) must refresh
      // this page, otherwise the toggles show stale values after a save.
      const remote = typeof ctx.get === 'function' ? ctx.get('remote') : undefined;
      if (remote && typeof remote.$on === 'function') {
        ctx.effect(() => remote.$on('settings/document-updated', () => { void store.refresh(); }),
          'aios-dsh-context: settings sync');
      }

      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          { name: 'settings.section', id: 'aios-context', order: 26, label: () => RT.t('nav') },
          SettingsPage,
        ),
      );

      ctx.slots.inject('plugins.detail.section', () =>
        ctx.slots.register(
          { name: 'plugins.detail.section', id: 'aios-context-switches', order: 18 },
          PluginsDetailSection,
        ),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply,
    };
  },
});
