import React, { useState } from 'react';
import {
  EuiAccordion,
  EuiBadge,
  EuiButton,
  EuiButtonEmpty,
  EuiFieldNumber,
  EuiFieldPassword,
  EuiFieldText,
  EuiFlexGroup,
  EuiFlexItem,
  EuiFormRow,
  EuiPanel,
  EuiSelect,
  EuiSpacer,
  EuiSwitch,
  EuiText,
  EuiTextArea,
} from '@elastic/eui';
import { NEW_MODEL, type ModelConnection, type SecretStatus, type TocharianAiSettings } from '../../common';
import { Api, t } from '../services';
import { ICONS } from '../icons';

interface Props {
  api: Api;
  form: TocharianAiSettings;
  ro: boolean;
  /** stored settings, to know which models exist on the server */
  saved: TocharianAiSettings;
  secrets: Record<string, SecretStatus>;
  encryptionKeyConfigured: boolean;
  set: <K extends keyof TocharianAiSettings>(k: K, v: TocharianAiSettings[K]) => void;
  /** saves pending changes; a model's key and test need the model stored */
  saveFirst: () => Promise<boolean>;
  onSecrets: (s: Record<string, SecretStatus>) => void;
  onError: (m: string) => void;
}

const newId = () => Math.random().toString(36).slice(2, 10);

/** Saved models: each with its own URL, key and prices; one default, an optional fallback. */
export const ModelsSection: React.FC<Props> = (p) => {
  const { form, ro, set } = p;
  const [open, setOpen] = useState<string | null>(form.models.length === 1 ? form.models[0].id : null);
  const update = (id: string, patch: Partial<ModelConnection>) => set('models', form.models.map((m) => (m.id === id ? { ...m, ...patch } : m)));
  const add = () => {
    const m: ModelConnection = { ...NEW_MODEL, id: newId() };
    set('models', [...form.models, m]);
    if (!form.defaultModelId) set('defaultModelId', m.id);
    setOpen(m.id);
  };
  const remove = (id: string) => {
    const rest = form.models.filter((m) => m.id !== id);
    set('models', rest);
    if (form.defaultModelId === id) set('defaultModelId', rest[0]?.id ?? '');
    if (form.fallbackModelId === id) set('fallbackModelId', '');
  };
  const options = form.models.map((m) => ({ value: m.id, text: label(m) }));

  return (
    <>
      {form.models.map((m) => (
        <React.Fragment key={m.id}>
          <EuiPanel hasBorder paddingSize="s">
            <EuiAccordion
              id={`model-${m.id}`}
              forceState={open === m.id ? 'open' : 'closed'}
              onToggle={(isOpen) => setOpen(isOpen ? m.id : null)}
              buttonContent={
                <EuiFlexGroup gutterSize="s" alignItems="center" responsive={false} wrap>
                  <EuiFlexItem grow={false}>
                    <strong>{label(m)}</strong>
                  </EuiFlexItem>
                  {m.name && m.model && m.name !== m.model ? (
                    <EuiFlexItem grow={false}>
                      <EuiText size="xs" color="subdued">
                        {m.model}
                      </EuiText>
                    </EuiFlexItem>
                  ) : null}
                  {m.id === form.defaultModelId ? (
                    <EuiFlexItem grow={false}>
                      <EuiBadge color="primary">{t('set.modelIsDefault')}</EuiBadge>
                    </EuiFlexItem>
                  ) : null}
                  {m.id === form.fallbackModelId ? (
                    <EuiFlexItem grow={false}>
                      <EuiBadge color="hollow">{t('set.modelIsFallback')}</EuiBadge>
                    </EuiFlexItem>
                  ) : null}
                  {!m.shared && m.id !== form.defaultModelId ? (
                    <EuiFlexItem grow={false}>
                      <EuiBadge color="hollow" iconType="lock">
                        {t('set.modelAdminsOnly')}
                      </EuiBadge>
                    </EuiFlexItem>
                  ) : null}
                </EuiFlexGroup>
              }
              extraAction={
                !ro ? (
                  <EuiButtonEmpty size="xs" color="danger" iconType="trash" onClick={() => remove(m.id)} aria-label={t('set.remove')}>
                    {t('set.remove')}
                  </EuiButtonEmpty>
                ) : undefined
              }
              paddingSize="s"
            >
              <ModelForm {...p} m={m} update={(patch) => update(m.id, patch)} />
            </EuiAccordion>
          </EuiPanel>
          <EuiSpacer size="s" />
        </React.Fragment>
      ))}
      {!form.models.length ? (
        <EuiText size="s" color="subdued">
          <p>{t('set.modelsNone')}</p>
        </EuiText>
      ) : null}
      {!ro ? (
        <EuiButtonEmpty size="s" iconType={ICONS.add} onClick={add}>
          {t('set.modelAdd')}
        </EuiButtonEmpty>
      ) : null}
      {form.models.length ? (
        <>
          <EuiSpacer size="m" />
          <EuiFormRow label={t('set.modelDefault')} helpText={t('set.modelDefaultHelp')}>
            <EuiSelect disabled={ro} value={form.defaultModelId} options={options} onChange={(e) => set('defaultModelId', e.target.value)} />
          </EuiFormRow>
          <EuiFormRow label={t('set.modelFallback')} helpText={t('set.modelFallbackHelp')}>
            <EuiSelect
              disabled={ro || form.models.length < 2}
              value={form.fallbackModelId}
              options={[{ value: '', text: t('set.modelNoFallback') }, ...options]}
              onChange={(e) => set('fallbackModelId', e.target.value)}
            />
          </EuiFormRow>
        </>
      ) : null}
    </>
  );
};

const label = (m: ModelConnection) => m.name || m.model || t('set.modelUnnamed');

const ModelForm: React.FC<Props & { m: ModelConnection; update: (p: Partial<ModelConnection>) => void }> = (p) => {
  const { m, ro, update, api } = p;
  const [keyInput, setKeyInput] = useState<string | null>(null);
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const stored = p.saved.models.find((x) => x.id === m.id);
  const secret = p.secrets[m.id];

  const saveKey = async () => {
    if (!keyInput) return;
    try {
      if (!(await p.saveFirst())) return;
      const r = await api.saveSecret(m.id, keyInput);
      p.onSecrets(r.secrets);
      setKeyInput(null);
    } catch (e: any) {
      p.onError(e?.body?.message ?? e?.message);
    }
  };
  const runTest = async () => {
    setTesting(true);
    setTest(null);
    try {
      if (!(await p.saveFirst())) return;
      const r = await api.testConnection(m.id);
      setTest(r.ok ? { ok: true, text: t('set.testOk', { ms: r.ms ?? 0 }) } : { ok: false, text: r.message ?? 'failed' });
    } finally {
      setTesting(false);
    }
  };

  return (
    <>
      <EuiFormRow label={t('set.modelLabel')} helpText={t('set.modelLabelHelp')}>
        <EuiFieldText disabled={ro} value={m.name} placeholder={m.model} onChange={(e) => update({ name: e.target.value })} />
      </EuiFormRow>
      <EuiFormRow label={t('set.provider')}>
        <EuiSelect
          disabled={ro}
          value={m.provider}
          options={[
            { value: 'openai', text: 'OpenAI (chat/completions)' },
            { value: 'anthropic', text: 'Anthropic (messages)' },
          ]}
          onChange={(e) => update({ provider: e.target.value as any })}
        />
      </EuiFormRow>
      <EuiFormRow label={t('set.baseUrl')} helpText={t('set.baseUrlHelp')}>
        <EuiFieldText disabled={ro} value={m.baseUrl} onChange={(e) => update({ baseUrl: e.target.value })} />
      </EuiFormRow>
      <EuiFormRow label={t('set.modelName')}>
        <EuiFieldText disabled={ro} value={m.model} placeholder="gpt-4.1 / claude-sonnet-4-5 / qwen2.5:32b" onChange={(e) => update({ model: e.target.value })} />
      </EuiFormRow>
      <EuiFormRow label={t('set.apiKey')} helpText={t('set.apiKeyHelp')}>
        {keyInput !== null ? (
          <EuiFlexGroup gutterSize="s" responsive={false}>
            <EuiFlexItem>
              <EuiFieldPassword type="dual" value={keyInput} onChange={(e) => setKeyInput(e.target.value)} autoComplete="new-password" />
            </EuiFlexItem>
            <EuiFlexItem grow={false}>
              <EuiButton onClick={saveKey} fill isDisabled={!keyInput}>
                {t('set.saveKey')}
              </EuiButton>
            </EuiFlexItem>
          </EuiFlexGroup>
        ) : (
          <EuiFlexGroup gutterSize="s" alignItems="center" responsive={false}>
            <EuiFlexItem grow={false}>
              {!stored ? (
                <EuiBadge color="hollow">{t('set.apiKeyUnset')}</EuiBadge>
              ) : secret?.preconfigured ? (
                <EuiBadge color="success">{t('set.apiKeyPreconfigured')}</EuiBadge>
              ) : secret?.isSet && secret.boundToCurrentUrl && stored.baseUrl === m.baseUrl && stored.provider === m.provider ? (
                <EuiBadge color="success">{t('set.apiKeySet')}</EuiBadge>
              ) : secret?.isSet ? (
                <EuiBadge color="warning">{t('set.apiKeyRebind')}</EuiBadge>
              ) : (
                <EuiBadge color="hollow">{t('set.apiKeyUnset')}</EuiBadge>
              )}
            </EuiFlexItem>
            {!ro && !secret?.preconfigured ? (
              <>
                <EuiFlexItem grow={false}>
                  <EuiButtonEmpty size="s" onClick={() => setKeyInput('')} isDisabled={!p.encryptionKeyConfigured}>
                    {t('set.replace')}
                  </EuiButtonEmpty>
                </EuiFlexItem>
                {secret?.isSet ? (
                  <EuiFlexItem grow={false}>
                    <EuiButtonEmpty
                      size="s"
                      color="danger"
                      onClick={async () => {
                        const r = await api.deleteSecret(m.id);
                        p.onSecrets(r.secrets);
                      }}
                    >
                      {t('set.remove')}
                    </EuiButtonEmpty>
                  </EuiFlexItem>
                ) : null}
              </>
            ) : null}
          </EuiFlexGroup>
        )}
      </EuiFormRow>
      <EuiFormRow label={t('set.proxy')} helpText={t('set.proxyHelp')}>
        <EuiFieldText disabled={ro} value={m.proxyUrl} onChange={(e) => update({ proxyUrl: e.target.value })} />
      </EuiFormRow>
      <EuiFormRow helpText={t('set.tlsVerifyHelp')}>
        <EuiSwitch disabled={ro} label={t('set.tlsVerify')} checked={m.tlsVerify} onChange={(e) => update({ tlsVerify: e.target.checked })} />
      </EuiFormRow>
      <EuiFormRow label={t('set.headers')} helpText={t('set.headersHelp')}>
        <EuiTextArea disabled={ro} rows={2} value={m.extraHeaders} onChange={(e) => update({ extraHeaders: e.target.value })} />
      </EuiFormRow>
      <EuiFormRow label={t('set.priceIn')} helpText={t('set.costHelp')}>
        <EuiFieldNumber disabled={ro} min={0} step={0.01} value={m.priceInputPerM} onChange={(e) => update({ priceInputPerM: Number(e.target.value) })} append="USD / 1M" />
      </EuiFormRow>
      <EuiFormRow label={t('set.priceOut')}>
        <EuiFieldNumber disabled={ro} min={0} step={0.01} value={m.priceOutputPerM} onChange={(e) => update({ priceOutputPerM: Number(e.target.value) })} append="USD / 1M" />
      </EuiFormRow>
      <EuiFormRow helpText={t('set.modelSharedHelp')}>
        <EuiSwitch disabled={ro} label={t('set.modelShared')} checked={m.shared} onChange={(e) => update({ shared: e.target.checked })} />
      </EuiFormRow>
      <EuiFormRow>
        <EuiFlexGroup gutterSize="s" alignItems="center" responsive={false}>
          <EuiFlexItem grow={false}>
            <EuiButton size="s" onClick={runTest} isLoading={testing} isDisabled={ro || !m.model}>
              {t('set.test')}
            </EuiButton>
          </EuiFlexItem>
          {test ? (
            <EuiFlexItem>
              <EuiText size="xs" color={test.ok ? 'success' : 'danger'}>
                {test.text}
              </EuiText>
            </EuiFlexItem>
          ) : null}
        </EuiFlexGroup>
      </EuiFormRow>
    </>
  );
};
