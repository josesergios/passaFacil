/**
 * PassaFácil — Utilitários puros (compartilhados entre navegador e suíte de testes)
 */

export const MAX_BYTES = 51200; // 50 KB para textos/links
export const MAX_FILE_BYTES = 15 * 1024 * 1024; // 15 MB para PDFs e imagens sem compressão
export const FILE_CHUNK_BYTES = 512 * 1024; // 512 KB binário (~699 KB em Base64 < 1 MiB do Firestore)
export const VALID_TYPES = ['LINK', 'TEXTO', 'NOTA'];

const textEncoder = new TextEncoder();

export function getByteSize(str) {
  return textEncoder.encode(str || '').length;
}

export function formatByteCounter(bytes) {
  if (bytes < 1024) return `${bytes} B / 50 KB`;
  return `${(bytes / 1024).toFixed(1)} KB / 50 KB`;
}

export function uint8ToBase64(bytes) {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export function base64ToUint8(base64) {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function formatFileSize(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function getFileEmoji(mimeType = '', fileName = '') {
  const mime = String(mimeType).toLowerCase();
  const name = String(fileName).toLowerCase();
  if (mime.startsWith('image/') || /\.(png|jpe?g|webp|gif|heic|raw|svg)$/.test(name)) return '🖼️';
  if (mime === 'application/pdf' || name.endsWith('.pdf')) return '📄';
  if (mime.includes('zip') || mime.includes('compressed') || /\.(zip|rar|7z|tar|gz)$/.test(name)) return '🗜️';
  if (mime.startsWith('audio/') || /\.(mp3|wav|m4a|flac|ogg)$/.test(name)) return '🎵';
  if (mime.startsWith('video/') || /\.(mp4|mov|webm|mkv)$/.test(name)) return '🎬';
  return '📎';
}

export function isUrl(text) {
  const trimmed = String(text || '').trim();
  if (!/^https?:\/\/[^\s]+$/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function looksLikeCode(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed || isUrl(trimmed)) return false;
  const codePatterns = [
    /^\s*(const|let|var|function|import|export|class|def|SELECT|INSERT|curl|git|npm|npx|docker|ssh)\b/m,
    /[{}\[\]];?\s*$/m,
    /=>/,
    /<\/?[a-z][\s\S]*>/i,
  ];
  return codePatterns.some((rx) => rx.test(trimmed));
}

export function detectContentType(text, manualType = 'AUTO') {
  if (manualType && manualType !== 'AUTO' && VALID_TYPES.includes(manualType)) {
    return manualType;
  }
  const trimmed = String(text || '').trim();
  if (isUrl(trimmed)) return 'LINK';
  if (trimmed.includes('\n') || trimmed.length > 180) return 'NOTA';
  return 'TEXTO';
}

export function normalizeCode(rawCode) {
  return String(rawCode || '').replace(/\D/g, '').slice(0, 6);
}

export function formatCodeDisplay(code6) {
  const clean = normalizeCode(code6);
  if (clean.length <= 3) return clean;
  return `${clean.slice(0, 3)}-${clean.slice(3)}`;
}

export function generateSixDigitCode(cryptoObj = globalThis.crypto) {
  const arr = new Uint32Array(1);
  cryptoObj.getRandomValues(arr);
  const num = 100000 + (arr[0] % 900000);
  return String(num);
}

export function buildDropUrl(code6, baseUrl = globalThis.location?.href || 'https://josesergios.github.io/passaFacil/') {
  const clean = normalizeCode(code6);
  const url = new URL(baseUrl);
  url.search = '';
  url.hash = '';
  url.searchParams.set('code', clean);
  return url.toString();
}

export function formatRelativeTime(timestampMs, nowMs = Date.now()) {
  if (!timestampMs) return 'agora';
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 15) return 'agora';
  if (diffSec < 60) return `há ${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `há ${diffMin} min`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `há ${diffHr}h`;
  const diffDays = Math.floor(diffHr / 24);
  return `há ${diffDays}d`;
}

export function formatCountdown(msRemaining) {
  const totalSec = Math.max(0, Math.floor(msRemaining / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (hrs > 0) return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
  return `${pad(mins)}:${pad(secs)}`;
}

export function getInitials(nameOrEmail) {
  if (!nameOrEmail) return 'PF';
  const clean = String(nameOrEmail).trim();
  if (!clean) return 'PF';
  const parts = clean.split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

export function mapAuthError(code) {
  const map = {
    'auth/invalid-credential': 'E-mail ou senha incorretos.',
    'auth/user-not-found': 'Conta não encontrada.',
    'auth/wrong-password': 'Senha incorreta.',
    'auth/email-already-in-use': 'Este e-mail já está em uso.',
    'auth/weak-password': 'A senha deve ter pelo menos 6 caracteres.',
    'auth/popup-closed-by-user': 'Login cancelado.',
    'auth/popup-blocked': 'Pop-up bloqueado pelo navegador. Redirecionando...',
    'auth/cancelled-popup-request': 'Solicitação de login cancelada. Tente novamente.',
    'auth/network-request-failed': 'Falha de rede ao conectar ao Google. Verifique sua conexão.',
    'auth/unauthorized-domain': 'Domínio não autorizado no Firebase Auth.',
  };
  if (map[code]) return map[code];
  return code
    ? `Não foi possível autenticar (${code}).`
    : 'Não foi possível autenticar. Tente novamente.';
}
