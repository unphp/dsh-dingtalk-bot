// Client half of @local/dingtalk-bot: the bot's settings page on the Plugins
// page. It edits the `dingtalk-bot` plugin entry's volatile configuration
// through the settings domain's shared config forms; the AppSecret field is
// write-only (the Host redacts secret values, so the page never receives one).
window.__ModuleLoader__.load({
  id: '@local/dingtalk-bot',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef } = React;

    /** Dictionary namespace owned by this page. */
    const NS = 'settings.dingtalkBot';

    const DICT = {
      zh: {
        title: '钉钉机器人',
        heading: '钉钉机器人桥接',
        intro: '通过钉钉企业内部应用机器人（Stream 模式）在群里 @机器人 下任务，DSH 在绑定的工作区中执行并回传结果。',
        enabled: '启用机器人',
        clientId: 'Client ID（AppKey）',
        clientSecret: 'Client Secret（AppSecret）',
        clientSecretHint: '只写不读：输入新值保存后更新；留空则保持已保存的值不变。',
        routes: '路由（每行一条：conversationId=工作区绝对路径）',
        routesHint: 'conversationId 整体复制机器人回复里的字符串（结尾的 == 也要带上）。# 开头为注释。',
        defaultWorkspace: '默认工作区（未匹配路由时使用）',
        allowedStaffIds: '发送者白名单（每行一个 staffId，留空=组织内所有人）',
        save: '保存',
        saving: '保存中…',
        saved: '已保存',
        nochange: '没有需要保存的修改',
        failed: '保存失败',
        loading: '加载配置…',
        unavailable: '当前部署不提供该配置页。',
      },
      en: {
        title: 'DingTalk bot',
        heading: 'DingTalk bot bridge',
        intro: 'Drive DSH from a DingTalk enterprise internal application bot (Stream mode): @-mention the bot in a bound chat and DSH runs the task in the mapped workspace, then replies with the result.',
        enabled: 'Enable bot',
        clientId: 'Client ID (AppKey)',
        clientSecret: 'Client Secret (AppSecret)',
        clientSecretHint: 'Write-only: saving a new value replaces it; leaving it blank keeps the stored value.',
        routes: 'Routes (one per line: conversationId=/absolute/workspace/path)',
        routesHint: 'Copy the conversation id verbatim from the bot\'s unbound-chat reply (keep any trailing ==). Lines starting with # are comments.',
        defaultWorkspace: 'Default workspace (used when no route matches)',
        allowedStaffIds: 'Sender allowlist (one staffId per line; empty = everyone in the organization)',
        save: 'Save',
        saving: 'Saving…',
        saved: 'Saved',
        nochange: 'Nothing to save',
        failed: 'Save failed',
        loading: 'Loading configuration…',
        unavailable: 'This deployment does not serve the settings page.',
      },
    };

    // Plain text fields copied verbatim into configuration on save.
    const TEXT_FIELDS = ['clientId', 'routes', 'defaultWorkspace', 'allowedStaffIds'];

    const labelStyle = {
      display: 'block',
      fontSize: 13,
      fontWeight: 600,
      margin: '14px 0 4px',
      color: 'var(--dsw-alias-text-primary, inherit)',
    };
    const hintStyle = {
      display: 'block',
      fontSize: 12,
      marginTop: 4,
      opacity: 0.7,
      color: 'var(--dsw-alias-text-secondary, inherit)',
    };
    const inputStyle = {
      width: '100%',
      boxSizing: 'border-box',
      padding: '6px 8px',
      fontSize: 13,
      borderRadius: 6,
      border: '1px solid var(--dsw-alias-border, rgba(128, 128, 128, 0.35))',
      background: 'var(--dsw-alias-bg-primary, transparent)',
      color: 'var(--dsw-alias-text-primary, inherit)',
      fontFamily: 'inherit',
    };
    const buttonStyle = {
      marginTop: 16,
      padding: '6px 16px',
      fontSize: 13,
      borderRadius: 6,
      border: '1px solid var(--dsw-alias-border, rgba(128, 128, 128, 0.35))',
      background: 'var(--dsw-alias-bg-secondary, rgba(128, 128, 128, 0.12))',
      color: 'var(--dsw-alias-text-primary, inherit)',
      cursor: 'pointer',
    };

    function TextField({ label, hint, value, onChange, type }) {
      return h('label', null,
        h('span', { style: labelStyle }, label),
        h('input', {
          type: type ?? 'text',
          style: inputStyle,
          value,
          onChange: (e) => onChange(e.target.value),
          autoComplete: 'off',
          spellCheck: false,
        }),
        hint ? h('span', { style: hintStyle }, hint) : null,
      );
    }

    function TextAreaField({ label, hint, value, onChange, rows }) {
      return h('label', null,
        h('span', { style: labelStyle }, label),
        h('textarea', {
          style: { ...inputStyle, resize: 'vertical' },
          rows: rows ?? 4,
          value,
          onChange: (e) => onChange(e.target.value),
          spellCheck: false,
        }),
        hint ? h('span', { style: hintStyle }, hint) : null,
      );
    }

    function SettingsPage({ form, t, view }) {
      const [draft, setDraft] = useState(null);
      const [status, setStatus] = useState('');
      // The secret is write-only: it starts empty on every load and is only
      // submitted when the user types a value.
      const [secretValue, setSecret] = useState('');
      const seeded = useRef(false);

      useEffect(() => {
        const update = () => {
          const snap = form.getSnapshot();
          if (snap.status === 'ready' && !seeded.current) {
            const value = snap.value ?? {};
            setDraft({
              enabled: Boolean(value.enabled),
              clientId: value.clientId ?? '',
              routes: value.routes ?? '',
              defaultWorkspace: value.defaultWorkspace ?? '',
              allowedStaffIds: value.allowedStaffIds ?? '',
            });
            seeded.current = true;
          }
        };
        update();
        return form.subscribe(update);
      }, [form]);

      // The Plugins page renders this entry twice per detail view: once with
      // view='summary' (the one-liner beside the title) and once with
      // view='page' (the form itself). Only the page view renders the form.
      if (view !== 'page') {
        return h('span', null, t('intro'));
      }

      if (draft === null) {
        // The form stays 'loading' only briefly; 'unavailable' means the Host
        // does not serve this namespace at all.
        return h('div', { style: { padding: 16 } }, t('loading'));
      }

      const setField = (key) => (next) => {
        setDraft((d) => ({ ...d, [key]: next }));
        setStatus('');
      };

      const save = async () => {
        setStatus(t('saving'));
        try {
          const snap = form.getSnapshot();
          const current = snap.value ?? {};
          const ops = [];
          if (draft.enabled !== Boolean(current.enabled)) ops.push(['enabled', draft.enabled]);
          for (const key of TEXT_FIELDS) {
            if (draft[key] !== (current[key] ?? '')) ops.push([key, draft[key]]);
          }
          if (secretValue) ops.push(['clientSecret', secretValue]);
          if (ops.length === 0) {
            setStatus(t('nochange'));
            return;
          }
          let ok = true;
          for (const [key, value] of ops) {
            const accepted = await form.set(key, value);
            if (!accepted) ok = false;
          }
          setSecret('');
          setStatus(ok ? t('saved') : t('failed'));
        } catch (err) {
          setStatus(`${t('failed')}: ${err?.message ?? err}`);
        }
      };

      return h('div', { style: { padding: 16, maxWidth: 640 } },
        h('h2', { style: { margin: '0 0 4px', fontSize: 16 } },
          t('heading'),
          h('span', { style: { marginLeft: 8, fontSize: 11, opacity: 0.55, fontWeight: 400 } }, 'v2'),
        ),
        h('p', { style: { margin: 0, fontSize: 13, opacity: 0.8 } }, t('intro')),

        h('label', { style: { ...labelStyle, display: 'flex', alignItems: 'center', gap: 8 } },
          h('input', {
            type: 'checkbox',
            checked: draft.enabled,
            onChange: (e) => setField('enabled')(e.target.checked),
          }),
          t('enabled'),
        ),

        h(TextField, {
          label: t('clientId'),
          value: draft.clientId,
          onChange: setField('clientId'),
        }),
        h(TextField, {
          label: t('clientSecret'),
          hint: t('clientSecretHint'),
          value: secretValue,
          onChange: setSecret,
          type: 'password',
        }),
        h(TextAreaField, {
          label: t('routes'),
          hint: t('routesHint'),
          value: draft.routes,
          onChange: setField('routes'),
          rows: 5,
        }),
        h(TextField, {
          label: t('defaultWorkspace'),
          value: draft.defaultWorkspace,
          onChange: setField('defaultWorkspace'),
        }),
        h(TextAreaField, {
          label: t('allowedStaffIds'),
          value: draft.allowedStaffIds,
          onChange: setField('allowedStaffIds'),
          rows: 3,
        }),

        h('div', { style: { display: 'flex', alignItems: 'center', gap: 12 } },
          h('button', { type: 'button', style: buttonStyle, onClick: save }, t('save')),
          status ? h('span', { style: { fontSize: 13, opacity: 0.8 } }, status) : null,
        ),
      );
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        // The client module can be mounted more than once per page load (boot
        // graph plus incremental scan). A page-load-scoped flag makes the
        // second mount a no-op regardless of slot-entry timing. The flag is
        // never cleared inside a page load: a later owner remount re-registers
        // through this fiber's own inject callback, which is the safe path.
        if (window.__dshDingtalkBotClientApplied) return;
        window.__dshDingtalkBotClientApplied = true;
        ctx.effect(() => ctx.locale.register(NS, DICT), 'dingtalk-bot: dictionaries');
        const t = ctx.locale.bind(NS);
        const form = ctx.configForms.get('dingtalk-bot');
        ctx.effect(
          () => ctx.configForms.whileServed(['dingtalk-bot'], () => ctx.slots.inject('plugins.item', () => ctx.slots.register({
            name: 'plugins.item',
            id: 'dingtalk-bot',
            order: 40,
            label: () => t('title'),
            locale: NS,
          }, (props) => h(SettingsPage, { form, t, view: props?.view })))),
          'dingtalk-bot: page',
        );
      },
    };
  },
});