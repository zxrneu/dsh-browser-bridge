import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { apply, createBrowserBridgeController } from '../lib/index.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('DSH community bundle manifest, patch, locale, icon, and client module contract', () => {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'dsh-browser-bridge');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.license, 'MIT');

  // 1. dsh.bundle.patch exists and references the exact package name
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');
  const patchPath = resolve(ROOT, pkg.dsh.bundle.patch);
  assert.ok(existsSync(patchPath), 'cordis.patch.yml must exist at package root');
  const patchText = readFileSync(patchPath, 'utf8');
  assert.match(patchText, /id:\s*browser-bridge/);
  assert.match(patchText, new RegExp(`name:\\s*['"]?${pkg.name}['"]?`));

  // 2. dsh.client declaration matches exports["./client"] and __ModuleLoader__ id
  assert.equal(pkg.dsh?.client?.platform, 'web');
  const clientRel = typeof pkg.exports['./client'] === 'string'
    ? pkg.exports['./client']
    : pkg.exports['./client']?.default;
  assert.ok(clientRel, 'exports["./client"] must be declared');
  const clientFile = resolve(ROOT, clientRel);
  assert.ok(existsSync(clientFile), 'client bundle file must exist');

  let loadedEntry = null;
  vm.runInNewContext(readFileSync(clientFile, 'utf8'), {
    window: {
      __ModuleLoader__: {
        load(entry) {
          loadedEntry = entry;
        },
      },
    },
  });
  assert.ok(loadedEntry, 'client bundle must register via window.__ModuleLoader__.load');
  assert.equal(loadedEntry.id, pkg.name, 'client __ModuleLoader__ id must equal package.json name');

  // 3. Icon conforms to DSH package-meta requirements (relative path, valid SVG, <= 256 KiB)
  assert.equal(pkg.icon, './icon.svg');
  assert.equal(pkg.exports['./icon'], './icon.svg');
  const iconFile = resolve(ROOT, pkg.icon);
  assert.ok(existsSync(iconFile), 'icon.svg must exist');
  const iconStat = statSync(iconFile);
  assert.ok(iconStat.isFile() && iconStat.size > 0 && iconStat.size <= 256 * 1024);
  assert.ok(readFileSync(iconFile, 'utf8').includes('<svg'));

  // 4. Locale files exist and carry valid meta.title & meta.description
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json');
  for (const lang of ['en', 'zh']) {
    const locPath = resolve(ROOT, 'locale', `${lang}.json`);
    assert.ok(existsSync(locPath), `locale/${lang}.json must exist`);
    const loc = JSON.parse(readFileSync(locPath, 'utf8'));
    assert.equal(typeof loc.meta?.title, 'string');
    assert.ok(loc.meta.title.trim().length > 0);
    assert.equal(typeof loc.meta?.description, 'string');
    assert.ok(loc.meta.description.trim().length > 0);
  }

  // 5. Bundled extension ZIP is present for one-click Web UI download
  assert.ok(existsSync(resolve(ROOT, 'assets/dsh-browser-bridge-extension.zip')));
});

test('Reverse proxy x-forwarded-proto upgrades pairing wsUrl to wss://', () => {
  const controller = createBrowserBridgeController(
    { webServer: { protocol: 'http:' } },
    { staticToken: 'dshbb_v1_' + 'z'.repeat(40) },
  );
  try {
    const httpsProxy = controller.getPairingBundle('dsh.example.com', 'https, http');
    assert.equal(httpsProxy.wsUrl, 'wss://dsh.example.com/_browser_bridge/ws');

    const localHttp = controller.getPairingBundle('127.0.0.1:3080', undefined);
    assert.equal(localHttp.wsUrl, 'ws://127.0.0.1:3080/_browser_bridge/ws');
  } finally {
    controller.dispose();
  }
});

test('Cordis 4 apply() returns undefined (with ctx.effect) or a disposer function, never a plain object', () => {
  const cleanups = [];
  const effectCtx = {
    effect(fn) {
      const dispose = fn();
      assert.equal(typeof dispose, 'function');
      cleanups.push(dispose);
    },
  };
  const retWithEffect = apply(effectCtx, { staticToken: 'dshbb_v1_' + 'a'.repeat(40) });
  assert.equal(retWithEffect, undefined, 'apply() must return undefined when ctx.effect is present (DSH 0.4.1+ Cordis)');
  for (const d of cleanups) d();

  const retWithoutEffect = apply({}, { staticToken: 'dshbb_v1_' + 'b'.repeat(40) });
  assert.equal(typeof retWithoutEffect, 'function', 'apply() must return a cleanup function when ctx.effect is absent');
  retWithoutEffect();

  // Regression: popup.css enforces [hidden] over display:flex
  const popupCss = readFileSync(resolve(ROOT, 'extension/popup/popup.css'), 'utf8');
  assert.match(popupCss, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
});
