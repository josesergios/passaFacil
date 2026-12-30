import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_BYTES,
  MAX_FILE_BYTES,
  FILE_CHUNK_BYTES,
  uint8ToBase64,
  base64ToUint8,
  getByteSize,
  formatByteCounter,
  formatFileSize,
  getFileEmoji,
  isUrl,
  looksLikeCode,
  detectContentType,
  normalizeCode,
  formatCodeDisplay,
  generateSixDigitCode,
  buildDropUrl,
  formatRelativeTime,
  formatCountdown,
  getInitials,
  mapAuthError,
} from '../utils.js';

test('getByteSize calcula corretamente UTF-8 (ASCII, acentos e emojis) e respeita limite de 50 KB', () => {
  assert.equal(getByteSize(''), 0);
  assert.equal(getByteSize('abc'), 3);
  assert.equal(getByteSize('ação'), 6); // ç (2 bytes) + ã (2 bytes)
  assert.equal(getByteSize('🔥'), 4);
  assert.equal(MAX_BYTES, 51200);
  assert.ok(getByteSize('a'.repeat(51199)) < MAX_BYTES);
  assert.ok(getByteSize('a'.repeat(51200)) >= MAX_BYTES);
});

test('formatByteCounter formata bytes e kilobytes corretamente', () => {
  assert.equal(formatByteCounter(0), '0 B / 50 KB');
  assert.equal(formatByteCounter(512), '512 B / 50 KB');
  assert.equal(formatByteCounter(1024), '1.0 KB / 50 KB');
  assert.equal(formatByteCounter(25600), '25.0 KB / 50 KB');
});

test('isUrl aceita http/https válidos e rejeita esquemas perigosos (XSS)', () => {
  assert.equal(isUrl('https://josesergios.github.io/passaFacil/'), true);
  assert.equal(isUrl('http://localhost:8080/?code=842190'), true);
  assert.equal(isUrl('javascript:alert(1)'), false);
  assert.equal(isUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isUrl('texto simples com https://no-meio.com'), false);
  assert.equal(isUrl(''), false);
});

test('looksLikeCode identifica trechos técnicos e ignora links/texto comum', () => {
  assert.equal(looksLikeCode('const x = () => 42;'), true);
  assert.equal(looksLikeCode('git push origin main'), true);
  assert.equal(looksLikeCode('<div>PassaFácil</div>'), true);
  assert.equal(looksLikeCode('https://github.com/josesergios/passaFacil'), false);
  assert.equal(looksLikeCode('Comprar leite e café hoje à tarde'), false);
});

test('detectContentType classifica LINK, TEXTO e NOTA automaticamente ou via seleção manual', () => {
  assert.equal(detectContentType('https://example.com'), 'LINK');
  assert.equal(detectContentType('Linha 1\nLinha 2'), 'NOTA');
  assert.equal(detectContentType('a'.repeat(181)), 'NOTA');
  assert.equal(detectContentType('Código rápido 123'), 'TEXTO');
  assert.equal(detectContentType('Qualquer coisa', 'NOTA'), 'NOTA');
  assert.equal(detectContentType('Qualquer coisa', 'INVALIDO'), 'TEXTO');
});

test('normalizeCode e formatCodeDisplay formatam códigos de 6 dígitos no padrão 842-190', () => {
  assert.equal(normalizeCode('842-190'), '842190');
  assert.equal(normalizeCode('abc842 190999'), '842190');
  assert.equal(formatCodeDisplay('842190'), '842-190');
  assert.equal(formatCodeDisplay('842'), '842');
  assert.equal(formatCodeDisplay('84-21-90'), '842-190');
});

test('generateSixDigitCode sempre retorna 6 dígitos numéricos entre 100000 e 999999', () => {
  for (let i = 0; i < 100; i++) {
    const code = generateSixDigitCode();
    assert.match(code, /^[1-9][0-9]{5}$/);
  }
});

test('buildDropUrl gera link limpo com ?code= removendo parâmetros e hash antigos', () => {
  const url = buildDropUrl('842-190', 'https://josesergios.github.io/passafacil/?old=1#secao');
  assert.equal(url, 'https://josesergios.github.io/passafacil/?code=842190');
});

test('formatRelativeTime calcula corretamente tempos relativos em pt-BR', () => {
  const now = 1_700_000_000_000;
  assert.equal(formatRelativeTime(now - 5_000, now), 'agora');
  assert.equal(formatRelativeTime(now - 30_000, now), 'há 30s');
  assert.equal(formatRelativeTime(now - 5 * 60_000, now), 'há 5 min');
  assert.equal(formatRelativeTime(now - 3 * 3600_000, now), 'há 3h');
  assert.equal(formatRelativeTime(now - 2 * 86400_000, now), 'há 2d');
});

test('formatCountdown formata MM:SS, HH:MM:SS e nunca exibe valores negativos', () => {
  assert.equal(formatCountdown(10 * 60_000), '10:00');
  assert.equal(formatCountdown(9 * 60_000 + 5_000), '09:05');
  assert.equal(formatCountdown(3661_000), '01:01:01');
  assert.equal(formatCountdown(-5000), '00:00');
});

test('getInitials e mapAuthError tratam entradas válidas e fallback', () => {
  assert.equal(getInitials('José Sérgio'), 'JS');
  assert.equal(getInitials('sergio@email.com'), 'SE');
  assert.equal(getInitials(''), 'PF');
  assert.equal(mapAuthError('auth/unauthorized-domain'), 'Domínio não autorizado no Firebase Auth.');
  assert.equal(mapAuthError('auth/unknown'), 'Não foi possível autenticar (auth/unknown).');
  assert.equal(mapAuthError(''), 'Não foi possível autenticar. Tente novamente.');
});

test('formatFileSize, getFileEmoji, constantes de chunks e conversão Base64 funcionam corretamente', () => {
  assert.equal(MAX_FILE_BYTES, 15 * 1024 * 1024);
  assert.equal(FILE_CHUNK_BYTES, 512 * 1024);
  assert.equal(formatFileSize(500), '500 B');
  assert.equal(formatFileSize(2048), '2.0 KB');
  assert.equal(formatFileSize(5 * 1024 * 1024), '5.0 MB');
  assert.equal(formatFileSize(2 * 1024 * 1024 * 1024), '2.00 GB');
  assert.equal(getFileEmoji('application/pdf', 'boleto.pdf'), '📄');
  assert.equal(getFileEmoji('image/png', 'foto.png'), '🖼️');
  assert.equal(getFileEmoji('application/zip', 'pacote.zip'), '🗜️');
  assert.equal(getFileEmoji('application/octet-stream', 'dados.bin'), '📎');

  const sample = new Uint8Array([0, 1, 2, 127, 128, 254, 255, 42, 99]);
  const b64 = uint8ToBase64(sample);
  assert.equal(typeof b64, 'string');
  assert.deepEqual(base64ToUint8(b64), sample);
});
