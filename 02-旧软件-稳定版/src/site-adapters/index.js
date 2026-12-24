/*
 * 站点适配器注册表。
 * 旧站点（上进/sipd）的代码暂时保留在 main.js / app.js 的原有分支里，
 * 这里只登记已经独立适配的站点；以后每适配一个站点，只新增一个 site-adapters/<host>.js。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory({ zhixue: require('./zhixue.js'), sipd: require('./sipd.js') });
  } else {
    root.SiteAdapters = factory({ zhixue: root.SiteAdaptersZhixue, sipd: root.SiteAdaptersSipd });
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (known) {
  'use strict';
  const list = Object.keys(known).map(k => known[k]).filter(Boolean);
  function forUrl(url) {
    const s = String(url || '');
    for (const a of list) {
      try { if (a.match && a.match(s)) return a; } catch (e) {}
    }
    return null;
  }
  function forHost(host) {
    const h = String(host || '').replace(/^\.+|\.+$/g, '').toLowerCase();
    return list.find(a => {
      try { return String(a.host || '').toLowerCase() === h; } catch (e) { return false; }
    }) || null;
  }
  return { list, forUrl, forHost, ids: list.map(a => a.id) };
});
