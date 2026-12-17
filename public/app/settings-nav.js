/* icolink · 设置页的分类导航、分层与搜索
   设置弹窗从「一长条设置组」改成按类别浏览：这个模块只负责分类目录的
   当前项、滚动定位与筛选显隐，不持有设置值，也不发请求。

   边界：字段值与保存逻辑仍在 app/controllers/settings.js；这里只读 DOM
   的 data-tier / data-settings-jump / .settings-cat 约定。 */

import { t } from '../i18n.js';

export const SETTINGS_ADVANCED_KEY = 'icolink.settings.advanced';

export function setActiveSettingsCategory(ctx, id) {
  const nav = ctx.ui.settingsNav;
  if (!nav) return;
  for (const button of nav.querySelectorAll('[data-settings-jump]')) {
    const active = button.dataset.settingsJump === id;
    button.classList.toggle('is-current', active);
    if (active) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
}

/** 分类容器与其内部设置组同步显隐：整类都被折叠/过滤掉时不留空白分隔。 */
function syncCategoryVisibility(ctx) {
  const { ui } = ctx;
  if (!ui.settingsForm) return;
  const cats = [...ui.settingsForm.querySelectorAll('.settings-cat')];
  for (const cat of cats) {
    const groups = [...cat.querySelectorAll('.field-group')];
    cat.hidden = groups.length > 0 && groups.every((group) => group.hidden);
  }
  if (!ui.settingsNav) return;
  const query = String(ui.setSearch?.value || '').trim();
  // 搜索结果是跨分类的扁平列表，分类导航此时没有意义。
  ui.settingsNav.hidden = Boolean(query);
  for (const button of ui.settingsNav.querySelectorAll('[data-settings-jump]')) {
    const target = ui.settingsForm.querySelector(`#${button.dataset.settingsJump}`);
    button.hidden = Boolean(target?.hidden);
  }
  const current = ui.settingsNav.querySelector('.settings-nav-btn.is-current');
  if ((!current || current.hidden) && cats.length) {
    const first = cats.find((cat) => !cat.hidden);
    if (first) setActiveSettingsCategory(ctx, first.id);
  }
  syncNavHeight(ctx);
}

/**
 * 把吸顶目录的实际高度写进 CSS 变量：目录在窄屏会换行（最高三行），
 * 跳转用的 scroll-margin-top 与滚动高亮阈值都必须跟着长，不能写死 52/64px。
 */
function syncNavHeight(ctx) {
  const { ui } = ctx;
  const body = ui.settingsDialog?.querySelector('.sheet-body');
  if (!body) return 0;
  const open = Boolean(ui.settingsDialog?.open);
  const height =
    open && ui.settingsNav && !ui.settingsNav.hidden
      ? Math.ceil(ui.settingsNav.getBoundingClientRect().height)
      : 0;
  body.style.setProperty('--settings-nav-h', `${height}px`);
  return height;
}

/**
 * 设置页的搜索与「显示高级设置」。
 *
 * 搜索优先于层级：只要命中就把那一组露出来，哪怕它属于高级且开关是关的——
 * 用户已经明确打了字，再按层级藏起来只会让人觉得搜索坏了。
 */
export function applySettingsFilter(ctx, rawQuery = '', { scroll = false } = {}) {
  const { ui } = ctx;
  if (!ui.settingsForm) return;
  const query = String(rawQuery || '')
    .trim()
    .toLowerCase();
  const showAdvanced = ui.setAdvanced ? ui.setAdvanced.checked : false;
  // 搜索覆盖全部设置组，不只高级组：常用项（语言、主题、预算、保留条数）
  // 同样要能被搜到、并在不匹配时让位。只有「无搜索词」时才按层级折叠。
  const groups = [...ui.settingsForm.querySelectorAll('.field-group')];
  let hits = 0;
  for (const group of groups) {
    const isAdvanced = group.dataset.tier === 'advanced';
    if (!query) {
      group.hidden = isAdvanced && !showAdvanced;
      continue;
    }
    const matched = group.textContent.toLowerCase().includes(query);
    group.hidden = !matched;
    if (matched) hits += 1;
  }
  syncCategoryVisibility(ctx);
  if (ui.setSearchNote) {
    ui.setSearchNote.hidden = !query;
    ui.setSearchNote.textContent = query
      ? hits
        ? t('找到 {n} 组设置', { n: hits })
        : t('没有匹配的设置')
      : '';
  }
  if (query && scroll) {
    const first = groups.find((group) => !group.hidden);
    first?.scrollIntoView({ block: 'nearest' });
  }
}

/** 每次打开设置都回到第一类（常规设置），并把导航当前项重置。 */
export function resetSettingsCategory(ctx) {
  const { ui } = ctx;
  const first = ui.settingsForm?.querySelector('.settings-cat:not([hidden])');
  if (first) setActiveSettingsCategory(ctx, first.id);
  const body = ui.settingsDialog?.querySelector('.sheet-body');
  if (body) body.scrollTop = 0;
  syncNavHeight(ctx);
}

export function bindSettingsNav(ctx) {
  const { ui, prefs } = ctx;
  // 点击目录后的平滑滚动期间，滚动监听不能把刚点中的类目又抢回上一块。
  let jumpUntil = 0;
  ui.setAdvanced?.addEventListener('change', () => {
    prefs.set(SETTINGS_ADVANCED_KEY, ui.setAdvanced.checked ? '1' : '0');
    applySettingsFilter(ctx, ui.setSearch?.value || '');
  });
  ui.setSearch?.addEventListener('input', () => applySettingsFilter(ctx, ui.setSearch.value));
  ui.setSearch?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    applySettingsFilter(ctx, ui.setSearch.value, { scroll: true });
  });

  // 分类导航：点击滚到对应分类块；滚动时把当前最近的一块标出来（角色是目录，
  // 不抢页签语义）。高级类被折叠时对应按钮也跟着隐藏，避免跳到空处。
  ui.settingsNav?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-settings-jump]');
    if (!button || button.hidden) return;
    const target = document.getElementById(button.dataset.settingsJump);
    if (!target || target.hidden) return;
    setActiveSettingsCategory(ctx, target.id);
    jumpUntil = Date.now() + 700;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' });
  });
  const settingsBody = ui.settingsDialog?.querySelector('.sheet-body');
  const updateNavHeight = () => syncNavHeight(ctx);
  window.addEventListener('resize', updateNavHeight);
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(updateNavHeight);
    if (ui.settingsNav) observer.observe(ui.settingsNav);
    if (settingsBody) observer.observe(settingsBody);
  }
  ui.settingsDialog?.addEventListener('close', updateNavHeight);
  settingsBody?.addEventListener(
    'scroll',
    () => {
      if (Date.now() < jumpUntil) return;
      if (!ui.settingsDialog?.open || String(ui.setSearch?.value || '').trim()) return;
      const navHeight =
        ui.settingsNav && !ui.settingsNav.hidden ? ui.settingsNav.getBoundingClientRect().height : 0;
      const top = settingsBody.getBoundingClientRect().top + navHeight + 16;
      let active = null;
      for (const cat of ui.settingsForm?.querySelectorAll('.settings-cat') || []) {
        if (cat.hidden) continue;
        if (cat.getBoundingClientRect().top <= top) active = cat;
      }
      if (active) setActiveSettingsCategory(ctx, active.id);
    },
    { passive: true },
  );

  // 「模型与 Harness」类目只做入口，不复制第二套 Harness 配置表单。
  ui.settingsOpenHarnesses?.addEventListener('click', () => {
    ui.settingsDialog?.close();
    ui.navSessions?.click();
    window.requestAnimationFrame(() => {
      document.querySelector('#harness-list .harness-main')?.focus();
    });
  });
}
