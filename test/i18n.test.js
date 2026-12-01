import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getDictionary,
  getStrings,
  resolveLocale,
  setLocale,
  t,
  translate,
} from '../src/i18n.js';
import { validateTypeText } from '../src/core/lang.js';

test('auto locale follows the VS Code display language', () => {
  assert.equal(resolveLocale('auto', 'zh-cn'), 'zh-cn');
  assert.equal(resolveLocale('auto', 'zh-TW'), 'zh-cn');
  assert.equal(resolveLocale('auto', 'en-US'), 'en');
  assert.equal(resolveLocale('auto', 'de'), 'en');
  assert.equal(resolveLocale('auto', undefined), 'en');
});

test('explicit language overrides the display language', () => {
  assert.equal(resolveLocale('en', 'zh-cn'), 'en');
  assert.equal(resolveLocale('zh-cn', 'en-US'), 'zh-cn');
});

test('translation supports placeholders and keeps unknown keys visible', () => {
  assert.equal(
    translate('en', 'host.summary.paramsRenamed', { count: 3 }),
    '3 parameter name(s)',
  );
  assert.equal(translate('zh-cn', 'host.summary.paramsRenamed', { count: 3 }), '3 个参数名');
  assert.equal(translate('en', 'no.such.key'), 'no.such.key');
});

test('both dictionaries expose exactly the same keys', () => {
  const en = Object.keys(getDictionary('en')).sort();
  const zh = Object.keys(getDictionary('zh-cn')).sort();
  assert.deepEqual(en, zh);
});

test('getStrings returns a copy so the webview cannot mutate the dictionary', () => {
  const strings = getStrings('en');
  strings['panel.heading'] = 'mutated';
  assert.equal(getStrings('en')['panel.heading'], 'Refactor function signature');
});

test('core messages follow the active locale', () => {
  setLocale('zh-cn');
  assert.equal(validateTypeText(''), '类型不能为空');
  assert.equal(t('core.type.empty'), '类型不能为空');

  setLocale('en');
  assert.equal(validateTypeText(''), 'Type must not be empty');
  assert.equal(t('core.type.empty'), 'Type must not be empty');

  setLocale('zh-cn');
});
