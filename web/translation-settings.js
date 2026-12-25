/* Settings are built synchronously in workbench.js. Avoid observing unrelated DOM updates. */
const CFTTranslation = (() => {
  const presets = {
    deepseek: ['https://api.deepseek.com', ['deepseek-flash', 'deepseek-v4-pro']],
    opencode: ['https://opencode.ai/inference/openai/v1', ['deepseek-v4.1-flash', 'deepseek-v4-pro', 'qwen3.8-max']],
    custom: ['', []]
  };
  const field = key => document.getElementById('setting-' + key);
  const t = key => CFTI18n.t('translation.' + key);
  function value(key, cfg) {
    const provider = cfg.translation_provider || (cfg.baidu_appid && cfg.baidu_key ? 'baidu' : 'deepseek');
    if (key === 'translation_provider') return provider;
    if (key === 'translation_model') return cfg[key] || presets[provider]?.[1][0] || '';
    if (key === 'translation_base_url') return cfg[key] || presets[provider]?.[0] || '';
    return cfg[key];
  }
  function relevant(key) {
    const provider = field('translation_provider')?.value;
    if (key === 'translation_provider') return true;
    if (key.startsWith('deepseek_')) return provider === 'deepseek';
    if (key.startsWith('baidu_')) return provider === 'baidu';
    if (key === 'translation_model') return !!presets[provider];
    return provider === 'opencode' || provider === 'custom';
  }
  function help(key) {
    if (key === 'deepseek_prompt') return t('promptHelp');
    if (key === 'deepseek_api_key') return t('keyHelp') + ' · api.deepseek.com';
    if (key === 'translation_provider') return t('providerHelp');
    if (key === 'translation_model') return t('modelHelp');
    return t('help');
  }
  function refresh(changed = false) {
    const select = field('translation_provider');
    if (!select) return;
    const panel = select.closest('[data-settings-panel]');
    const [base, models] = presets[select.value] || ['', []];
    if (changed) {
      field('translation_base_url').value = base;
      field('translation_protocol').value = 'chat';
      field('translation_model').value = models[0] || '';
      filterWorkbenchSettings();
      window.CFTEndfieldSettings?.refresh();
    }
    const model = field('translation_model');
    let list = document.getElementById('translationModels');
    if (!list) {
      list = document.createElement('datalist');
      list.id = 'translationModels';
      model.after(list);
      model.setAttribute('list', list.id);
    }
    list.replaceChildren(...models.map(id => new Option(id, id)));
    panel.querySelector('header p').textContent = t('detailHint');
    for (const input of panel.querySelectorAll('[data-key^="deepseek_"],[data-key^="translation_"]')) {
      const key = input.dataset.key, row = input.closest('.setting-row');
      const label = t(key), hint = help(key);
      row.querySelector('.setting-copy label').textContent = label;
      row.querySelector('.setting-copy p').textContent = hint;
      row.dataset.settingSearch = (label + ' ' + hint + ' ' + key).toLowerCase();
      input.setAttribute('aria-label', label);
      row.querySelector('.ef-select-trigger')?.setAttribute('aria-label', label);
    }
    const test = document.getElementById('btnTestBaidu');
    const caption = test.querySelector('.ef-action-caption .cft-optical-ink,.cft-optical-ink') ||
      test.querySelector('.ef-action-caption') || test;
    if (caption.textContent !== t('test')) caption.textContent = t('test');
  }
  function testFields() {
    const fields = {};
    for (const input of document.querySelectorAll('#settings-translation [data-key]:not([data-key="auto_translate"])')) {
      if (relevant(input.dataset.key)) fields[input.dataset.key] = input.value;
    }
    return fields;
  }
  document.addEventListener('change', event => {
    if (event.target.id === 'setting-translation_provider') refresh(true);
  });
  window.addEventListener('cft:language-changed', () => refresh());
  return {value, help, relevant, refresh, testFields};
})();
