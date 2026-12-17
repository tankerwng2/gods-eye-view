// The air-quality card hands the panel its bands already worded for display,
// and the breakdown bar words its parts itself. A band that arrives worded is
// looked up a second time, that lookup misses (the catalog is keyed by the
// source string), and every render logs "no <locale> translation for …".
// A band therefore carries `key` and `context`: the bar words those once, and
// the card's own label stays as it was.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { installVueDom } from '../testSupport/vueDom.mjs';
import { setLocale } from '../i18n/index.js';

let mount;
let ContextSummary;
let uninstall;

before(async () => {
  uninstall = installVueDom();
  ({ mount } = await import('@vue/test-utils'));
  ContextSummary = (await import('./views/panels/ContextSummary.vue')).default;
});

after(() => uninstall?.());

const bandsSummary = () => ({
  headline: '',
  note: '',
  items: [],
  bands: [
    { label: '良好', key: 'Good', context: 'EEA hourly quality', count: 4, color: '#22c55e' },
    { label: '中等', key: 'Moderate', context: 'EEA hourly quality', count: 100, color: '#eab308' },
  ],
});

test('the bar words a band once, in the page language, and says nothing', async () => {
  await setLocale('zh-CN');
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...args) => void warnings.push(String(args[0] ?? ''));
  let wrapper;
  try {
    wrapper = mount(ContextSummary, { props: { summary: bandsSummary() } });
  } finally {
    console.warn = realWarn;
  }
  const bar = wrapper.find('.view-context__bar');
  assert.ok(bar.exists(), '有分档就该画出分解条');
  const aria = bar.attributes('aria-label') ?? '';
  assert.ok(
    aria.includes('良好') && aria.includes('中等'),
    `分解条念的是中文档位，实收=${aria}`,
  );
  assert.deepEqual(
    warnings.filter((line) => line.includes('no zh-CN translation')),
    [],
    '上一次词就够，不该再报缺词条',
  );
});

test('a band with no key still shows the label it was given', async () => {
  await setLocale('zh-CN');
  const summary = bandsSummary();
  for (const band of summary.bands) {
    delete band.key;
    delete band.context;
  }
  const wrapper = mount(ContextSummary, { props: { summary } });
  const aria = wrapper.find('.view-context__bar').attributes('aria-label') ?? '';
  assert.ok(
    aria.includes('良好') && aria.includes('中等'),
    `没带 key 的分档照原样显示，实收=${aria}`,
  );
});
