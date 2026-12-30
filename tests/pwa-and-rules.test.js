import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('manifest.json atende todos os requisitos PWA Android e aponta para ícones existentes', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));

  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.theme_color, '#091016');
  assert.equal(manifest.background_color, '#091016');

  const sizes = manifest.icons.map((i) => i.sizes);
  assert.ok(sizes.includes('192x192'), 'Deve incluir ícone 192x192');
  assert.ok(sizes.includes('512x512'), 'Deve incluir ícone 512x512');

  for (const icon of manifest.icons) {
    const filePath = path.join(ROOT, icon.src.replace(/^\.\//, ''));
    assert.ok(fs.existsSync(filePath), `Ícone ausente no disco: ${icon.src}`);
    assert.ok(fs.statSync(filePath).size > 0, `Ícone vazio: ${icon.src}`);
  }
});

test('sw.js faz cache de todos os arquivos estáticos essenciais e ignora APIs do Firebase', () => {
  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');

  for (const asset of ['./index.html', './styles.css', './app.js', './utils.js', './chunks.js', './qrcode.min.js', './manifest.json']) {
    assert.ok(sw.includes(`'${asset}'`), `sw.js deve incluir ${asset} no cache estático`);
  }
  assert.ok(sw.includes("cache: 'no-cache'"), 'sw.js deve revalidar JS/CSS/HTML contra cache HTTP');
  assert.ok(sw.includes('firestore.googleapis.com'), 'sw.js deve ignorar chamadas do Firestore');
  assert.ok(sw.includes('identitytoolkit.googleapis.com'), 'sw.js deve ignorar chamadas do Firebase Auth');
});

test('firestore.rules mantém todas as garantias de segurança da auditoria (nota >= 4)', () => {
  const rules = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');

  assert.ok(rules.includes("rules_version = '2';"), 'Deve usar rules_version 2');
  assert.ok(rules.includes('allow list: if false;'), 'Deve bloquear listagem em /drops e /fileDrops');
  assert.ok(rules.includes('keys().hasOnly('), 'Deve restringir schema com keys().hasOnly');
  assert.ok(rules.includes('51200'), 'Deve limitar conteúdo de texto a 50 KB');
  assert.ok(rules.includes('15728640'), 'Deve limitar tamanho de arquivo a 15 MB');
  assert.ok(rules.includes('.toUtf8().size()'), 'Deve usar o método válido toUtf8().size() do Firestore Rules');
  assert.equal(rules.includes('.utf8()'), false, 'Não deve usar o método inexistente .utf8()');
  assert.ok(rules.includes('createdAt == request.time'), 'Deve validar createdAt == request.time');
  assert.ok(rules.includes("duration.value(25, 'h')"), 'Deve limitar validade máxima do expiresAt');
  assert.ok(rules.includes('match /users/{uid}/files/{fileId}'), 'Deve proteger arquivos privados em chunks no Modo Pessoal');
  assert.ok(rules.includes('match /fileDrops/{code6Digits}'), 'Deve proteger arquivos temporários em chunks na Entrega Segura');
  assert.ok(rules.includes('chunkIndex == string(request.resource.data.index)'), 'Deve amarrar chunkIndex ao campo index');
  assert.ok(rules.includes('resource != null'), 'Deve proteger dereferência de resource.data');
  assert.ok(rules.includes('allow update: if false;'), 'Deve bloquear updates mutáveis');
  assert.ok(rules.includes('match /{document=**}'), 'Deve possuir regra explícita de default-deny');
  assert.ok(rules.includes('request.auth.token.email_verified == true'), 'Deve exigir e-mail verificado');
  assert.ok(
    rules.includes("request.auth.token.email == 'sergiovictor10.sv10@gmail.com'"),
    'Deve restringir acesso autenticado exclusivamente ao e-mail do proprietário'
  );
});

test('index.html contém todos os IDs referenciados por app.js', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');

  assert.ok(html.includes('<script type="module" src="./app.js"></script>'));
  assert.ok(html.includes('<link rel="manifest" href="./manifest.json" />'));

  const idRefs = [...appJs.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(idRefs.length > 20, 'Deve extrair referências de IDs do DOM em app.js');

  for (const id of idRefs) {
    assert.ok(
      html.includes(`id="${id}"`),
      `ID "${id}" referenciado em app.js não encontrado em index.html`
    );
  }
});

test('app.js não contém API Key hardcoded e .gitignore protege firebase-config.js', () => {
  const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');

  assert.equal(/AIza[0-9A-Za-z_-]{20,}/.test(appJs), false, 'app.js não deve conter API Key hardcoded');
  assert.ok(appJs.includes('./firebase-config.js'), 'app.js deve carregar ./firebase-config.js dinamicamente');
  assert.ok(gitignore.includes('firebase-config.js'), '.gitignore deve ignorar firebase-config.js');
});

test('todas as propriedades state.<prop> usadas em app.js estão declaradas em const state', () => {
  const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const stateMatch = appJs.match(/const state = \{([\s\S]*?)\};/);
  assert.ok(stateMatch, 'Deve encontrar declaração const state = { ... } em app.js');

  const declared = new Set([...stateMatch[1].matchAll(/^\s*(\w+):/gm)].map((m) => m[1]));
  const used = new Set([...appJs.matchAll(/\bstate\.(\w+)\b/g)].map((m) => m[1]));
  const missing = [...used].filter((k) => !declared.has(k));

  assert.deepEqual(missing, [], `Propriedades usadas em state.* mas não declaradas: ${missing.join(', ')}`);
});

test('todos os assets de sw.js existem no disco, são copiados no deploy-pages.yml e QR Code é 100% local', () => {
  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deploy-pages.yml'), 'utf8');

  const listMatch = sw.match(/const STATIC_ASSETS = \[([\s\S]*?)\];/);
  assert.ok(listMatch, 'sw.js deve declarar STATIC_ASSETS');

  const assets = [...listMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(assets.length >= 8, 'STATIC_ASSETS deve conter os arquivos principais do PWA');

  for (const asset of assets) {
    if (asset === './') continue;
    const relPath = asset.replace(/^\.\//, '');
    const absPath = path.join(ROOT, relPath);
    assert.ok(fs.existsSync(absPath), `Asset listado no sw.js não existe no disco: ${relPath}`);
    assert.ok(fs.statSync(absPath).size > 0, `Asset listado no sw.js está vazio: ${relPath}`);

    if (!relPath.startsWith('icons/')) {
      assert.ok(
        workflow.includes(relPath),
        `Asset ${relPath} está no sw.js mas não é copiado em deploy-pages.yml`
      );
    }
  }

  assert.ok(html.includes('src="./qrcode.min.js"'), 'index.html deve carregar ./qrcode.min.js localmente');
  assert.equal(html.includes('cdn.jsdelivr.net'), false, 'index.html não deve depender de CDN externo para QR Code');
});
