import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, 'http://127.0.0.1');
      let rel = decodeURIComponent(reqUrl.pathname);
      if (rel === '/') rel = '/index.html';

      // Força Modo Demo nos testes E2E (nunca toca no Firebase real)
      if (rel === '/firebase-config.js') {
        res.writeHead(404);
        res.end('Not found (Demo Mode E2E)');
        return;
      }

      const filePath = path.resolve(ROOT, `.${rel}`);
      if (!filePath.startsWith(ROOT) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      const ext = path.extname(filePath);
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });

    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function launchCdpSession(chromeBin) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'passafacil-e2e-'));
  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );

  const wsBrowserUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timeout ao iniciar Chrome headless')), 12000);
    let stderr = '';
    chrome.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    chrome.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome encerrou inesperadamente (code ${code})`));
    });
  });

  const debugOrigin = new URL(wsBrowserUrl).origin.replace('ws://', 'http://');
  const pages = await (await fetch(`${debugOrigin}/json/list`)).json();
  const pageTarget = pages.find((t) => t.type === 'page') || pages[0];
  assert.ok(pageTarget?.webSocketDebuggerUrl, 'Alvo de página CDP não encontrado');

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  });

  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async function evaluate(expression) {
    const res = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Erro JS na página: ${res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  async function waitFor(predicateExpr, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await evaluate(`Boolean(${predicateExpr})`)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Timeout aguardando condição: ${predicateExpr}`);
  }

  async function navigate(url) {
    await send('Page.navigate', { url });
    await waitFor(`document.readyState === 'complete'`);
  }

  async function close() {
    try { ws.close(); } catch {}
    try { chrome.kill('SIGTERM'); } catch {}
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }

  await send('Page.enable');
  await send('Runtime.enable');

  return { send, evaluate, waitFor, navigate, close };
}

const chromeBin = findChromeBinary();

test(
  'E2E: Fluxos críticos (Auth Demo, Modo Pessoal, QR Code offline e Entrega Segura com autodestruição)',
  { skip: !chromeBin ? 'Chrome/Chromium não encontrado no ambiente' : false },
  async () => {
    const { server, baseUrl } = await startStaticServer();
    const cdp = await launchCdpSession(chromeBin);

    try {
      // 1. Abertura inicial: skeleton some e gate deslogado aparece
      await cdp.navigate(`${baseUrl}/`);
      await cdp.waitFor(`!document.getElementById('personalAuthGate').classList.contains('hidden')`);
      const skeletonHidden = await cdp.evaluate(
        `document.getElementById('personalAuthLoading').classList.contains('hidden')`
      );
      assert.equal(skeletonHidden, true, 'Skeleton inicial deve ser ocultado após resolução de auth');

      // 2. Login no Modo Demo
      await cdp.evaluate(`document.getElementById('gateSignInBtn').click()`);
      await cdp.waitFor(`!document.getElementById('authModal').classList.contains('hidden')`);
      await cdp.evaluate(`document.getElementById('googleSignInBtn').click()`);
      await cdp.waitFor(`!document.getElementById('personalAuthedContent').classList.contains('hidden')`);

      const accountLabel = await cdp.evaluate(`document.getElementById('accountLabel').textContent.trim()`);
      assert.equal(accountLabel, 'Usuário');

      // 3. Modo Pessoal: criar item, validar contador e excluir
      const initialCount = await cdp.evaluate(`document.querySelectorAll('#personalItemsList .item-card').length`);
      const uniqueText = `Teste E2E PassaFácil ${Date.now()}`;
      await cdp.evaluate(`(() => {
        const input = document.getElementById('personalInput');
        input.value = ${JSON.stringify(uniqueText)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('personalComposerForm').requestSubmit();
      })()`);

      await cdp.waitFor(
        `document.querySelectorAll('#personalItemsList .item-card').length === ${initialCount + 1}`
      );
      const firstCardText = await cdp.evaluate(
        `document.querySelector('#personalItemsList .item-card .item-content').textContent`
      );
      assert.equal(firstCardText, uniqueText);

      // Excluir item criado
      await cdp.evaluate(`document.querySelector('#personalItemsList .item-card .delete-btn').click()`);
      await cdp.waitFor(
        `document.querySelectorAll('#personalItemsList .item-card').length === ${initialCount}`
      );

      // 4. Entrega Segura: gerar código 6 dígitos com autodestruição + abrir QR Code local
      await cdp.evaluate(`document.getElementById('tabSafeDrop').click()`);
      await cdp.waitFor(`!document.getElementById('panelSafeDrop').classList.contains('hidden')`);

      const secretDrop = `SEGREDO-E2E-${Date.now()}`;
      await cdp.evaluate(`(() => {
        const ta = document.getElementById('dropContentInput');
        ta.value = ${JSON.stringify(secretDrop)};
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('burnAfterReadingToggle').checked = true;
        document.getElementById('createDropForm').requestSubmit();
      })()`);

      await cdp.waitFor(`!document.getElementById('activeDropCard').classList.contains('hidden')`);
      const codeDisplay = await cdp.evaluate(`document.getElementById('activeDropCode').textContent.trim()`);
      assert.match(codeDisplay, /^[1-9][0-9]{2}-[0-9]{3}$/);
      const cleanCode = codeDisplay.replace(/\D/g, '');

      // Validar QR Code renderizado localmente via ./qrcode.min.js
      await cdp.evaluate(`document.getElementById('showQrCodeBtn').click()`);
      await cdp.waitFor(`!document.getElementById('qrModal').classList.contains('hidden')`);
      const hasQrSvg = await cdp.evaluate(`Boolean(document.querySelector('#qrCanvasContainer svg'))`);
      assert.equal(hasQrSvg, true, 'QR Code deve renderizar SVG localmente via qrcode.min.js');
      await cdp.evaluate(`document.querySelector('#qrModal .modal-close').click()`);

      // 5. Sair da conta e abrir ?code= sem login (1ª leitura abre e autodestrói)
      await cdp.evaluate(`document.getElementById('accountBtn').click()`);
      await cdp.waitFor(`!document.getElementById('authModal').classList.contains('hidden')`);
      await cdp.evaluate(`document.getElementById('signOutBtn').click()`);
      await cdp.waitFor(`document.getElementById('accountLabel').textContent.trim() === 'Entrar'`);

      await cdp.navigate(`${baseUrl}/?code=${cleanCode}`);
      await cdp.waitFor(`!document.getElementById('receivedResultBox').classList.contains('hidden')`);
      const receivedText = await cdp.evaluate(
        `document.getElementById('receivedContentText').textContent.trim()`
      );
      assert.equal(receivedText, secretDrop, 'Deve recuperar o conteúdo exato sem login via ?code=');

      // 6. Segunda abertura do mesmo código deve falhar (autodestruído)
      await cdp.navigate(`${baseUrl}/?code=${cleanCode}`);
      await cdp.waitFor(`document.getElementById('toastContainer').textContent.includes('inválido')`);
      const boxStillHidden = await cdp.evaluate(
        `document.getElementById('receivedResultBox').classList.contains('hidden')`
      );
      assert.equal(boxStillHidden, true, 'Código autodestruído não pode ser aberto novamente');
    } finally {
      await cdp.close();
      server.close();
    }
  }
);
