/**
 * ============================================================================
 * PassaFácil — Transferência Segura e Área de Transferência (PC ↔ Celular)
 * ES Modules Puro via CDN • 100% compatível com Firebase Spark (Plano Gratuito)
 * ============================================================================
 *
 * REGRAS DE SEGURANÇA DO CLOUD FIRESTORE (cole em Firebase Console > Firestore > Regras):
 * ----------------------------------------------------------------------------
 * rules_version = '2';
 * service cloud.firestore {
 *   match /databases/{database}/documents {
 *
 *     // 1. Coleção privada do usuário: /users/{uid}/items/{itemId}
 *     // Apenas o próprio usuário autenticado pode ler e escrever seus itens.
 *     match /users/{uid}/items/{itemId} {
 *       allow read, write: if request.auth != null && request.auth.uid == uid;
 *     }
 *
 *     // 2. Coleção temporária de Entrega Segura: /drops/{code6Digits}
 *     // Campos: { content, type, createdAt, expiresAt, burnAfterReading, ownerUid }
 *     match /drops/{code6Digits} {
 *       // Bloqueia listagem geral para impedir varredura de códigos ativos
 *       allow list: if false;
 *
 *       // Permite leitura direta (get) sem login apenas se ainda não expirou
 *       allow get: if request.time < resource.data.expiresAt;
 *
 *       // Permite criação apenas autenticado, dono válido e conteúdo < 50 KB
 *       allow create: if request.auth != null
 *         && code6Digits.matches('^[0-9]{6}$')
 *         && request.resource.data.ownerUid == request.auth.uid
 *         && request.resource.data.content is string
 *         && request.resource.data.content.utf8().size() > 0
 *         && request.resource.data.content.utf8().size() < 51200
 *         && request.resource.data.type in ['LINK', 'TEXTO', 'NOTA']
 *         && request.resource.data.burnAfterReading is bool
 *         && request.resource.data.expiresAt is timestamp
 *         && request.resource.data.expiresAt > request.time;
 *
 *       // Entregas temporárias são imutáveis
 *       allow update: if false;
 *
 *       // Permite excluir pelo dono OU quando autodestruir ao abrir estiver ativo
 *       allow delete: if (request.auth != null && request.auth.uid == resource.data.ownerUid)
 *         || resource.data.burnAfterReading == true;
 *     }
 *   }
 * }
 *
 * POLÍTICA TTL (EXPIRAÇÃO AUTOMÁTICA NO FIRESTORE — PLANO GRATUITO SPARK):
 * ----------------------------------------------------------------------------
 * Para que o Firestore exclua automaticamente documentos expirados sem custo:
 * 1. Acesse o Firebase Console > Firestore Database > aba "Time-to-live" (TTL).
 * 2. Clique em "Criar política" (Create policy).
 * 3. Grupo de coleções (Collection group): drops
 * 4. Campo de carimbo de data/hora (Timestamp field): expiresAt
 * 5. Salve e aguarde a ativação. O Firestore removerá documentos expirados
 *    automaticamente em segundo plano (e as regras acima já bloqueiam a leitura
 *    no segundo exato da expiração).
 * ============================================================================
 */

import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.3.1/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
} from 'https://www.gstatic.com/firebasejs/11.3.1/firebase-auth.js';
import {
  getFirestore,
  collection,
  doc,
  addDoc,
  setDoc,
  getDoc,
  deleteDoc,
  query,
  orderBy,
  limit,
  onSnapshot,
  serverTimestamp,
  Timestamp,
} from 'https://www.gstatic.com/firebasejs/11.3.1/firebase-firestore.js';

// ============================================================================
// CONFIGURAÇÃO DO FIREBASE (Projeto isolado: passafacil-app-2026)
// ============================================================================
const firebaseConfig = {
  apiKey: 'AIzaSyDxHwL-nVIajYoBaBYs5vt1lFKybMy-cUI',
  authDomain: 'passafacil-app-2026.firebaseapp.com',
  projectId: 'passafacil-app-2026',
  storageBucket: 'passafacil-app-2026.firebasestorage.app',
  messagingSenderId: '47007722475',
  appId: '1:47007722475:web:6918acc180457fad3687ae',
};

const MAX_BYTES = 51200; // 50 KB
const IS_DEMO_MODE =
  !firebaseConfig.apiKey ||
  firebaseConfig.apiKey === 'SUA_API_KEY' ||
  firebaseConfig.projectId === 'SEU_PROJETO';

// Instâncias Firebase (inicializadas apenas quando credenciais reais existem)
let app = null;
let auth = null;
let db = null;

if (!IS_DEMO_MODE) {
  app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  db = getFirestore(app);
}

// ============================================================================
// ESTADO DA APLICAÇÃO
// ============================================================================
const state = {
  mode: 'personal', // 'personal' | 'safedrop'
  user: null,
  selectedType: 'AUTO',
  selectedTtlMinutes: 10,
  items: [],
  unsubscribeItems: null,
  activeDrop: null, // { code, content, type, expiresAtMs, burnAfterReading }
  countdownTimer: null,
  relativeTimeTimer: null,
  deferredInstallPrompt: null,
};

// ============================================================================
// REFERÊNCIAS DO DOM
// ============================================================================
const $ = (id) => document.getElementById(id);

const els = {
  statusBadge: $('statusBadge'),
  statusText: $('statusText'),
  installPwaBtn: $('installPwaBtn'),
  accountBtn: $('accountBtn'),
  accountAvatar: $('accountAvatar'),
  accountLabel: $('accountLabel'),

  demoBanner: $('demoBanner'),
  dismissDemoBanner: $('dismissDemoBanner'),

  tabPersonal: $('tabPersonal'),
  tabSafeDrop: $('tabSafeDrop'),
  panelPersonal: $('panelPersonal'),
  panelSafeDrop: $('panelSafeDrop'),

  personalAuthGate: $('personalAuthGate'),
  personalAuthedContent: $('personalAuthedContent'),
  gateSignInBtn: $('gateSignInBtn'),
  gateGoToReceiveBtn: $('gateGoToReceiveBtn'),

  personalComposerForm: $('personalComposerForm'),
  personalInput: $('personalInput'),
  personalByteCounter: $('personalByteCounter'),
  pasteClipboardBtn: $('pasteClipboardBtn'),
  personalSendBtn: $('personalSendBtn'),
  personalItemCount: $('personalItemCount'),
  personalItemsList: $('personalItemsList'),
  personalEmptyState: $('personalEmptyState'),

  activeDropCard: $('activeDropCard'),
  activeDropCode: $('activeDropCode'),
  copyCodeShowcase: $('copyCodeShowcase'),
  countdownText: $('countdownText'),
  activeDropBurnBadge: $('activeDropBurnBadge'),
  activeDropTypeBadge: $('activeDropTypeBadge'),
  copyDropLinkBtn: $('copyDropLinkBtn'),
  showQrCodeBtn: $('showQrCodeBtn'),
  revokeActiveDropBtn: $('revokeActiveDropBtn'),

  receiveCodeForm: $('receiveCodeForm'),
  receiveCodeInput: $('receiveCodeInput'),
  receiveCodeBtn: $('receiveCodeBtn'),
  receivedResultBox: $('receivedResultBox'),
  receivedTypeTag: $('receivedTypeTag'),
  receivedBurnNotice: $('receivedBurnNotice'),
  receivedContentText: $('receivedContentText'),
  copyReceivedBtn: $('copyReceivedBtn'),
  openReceivedLinkBtn: $('openReceivedLinkBtn'),
  clearReceivedBtn: $('clearReceivedBtn'),

  dropAuthNotice: $('dropAuthNotice'),
  dropSignInBtn: $('dropSignInBtn'),
  createDropForm: $('createDropForm'),
  dropContentInput: $('dropContentInput'),
  dropByteCounter: $('dropByteCounter'),
  burnAfterReadingToggle: $('burnAfterReadingToggle'),
  createDropSubmitBtn: $('createDropSubmitBtn'),

  authModal: $('authModal'),
  authModalSignedOut: $('authModalSignedOut'),
  authModalSignedIn: $('authModalSignedIn'),
  googleSignInBtn: $('googleSignInBtn'),
  emailAuthForm: $('emailAuthForm'),
  authEmail: $('authEmail'),
  authPassword: $('authPassword'),
  emailSignUpBtn: $('emailSignUpBtn'),
  profileAvatarLg: $('profileAvatarLg'),
  profileName: $('profileName'),
  profileEmail: $('profileEmail'),
  profileBackendMode: $('profileBackendMode'),
  signOutBtn: $('signOutBtn'),

  qrModal: $('qrModal'),
  qrCanvasContainer: $('qrCanvasContainer'),
  qrModalCodeText: $('qrModalCodeText'),
  qrCopyLinkBtn: $('qrCopyLinkBtn'),

  toastContainer: $('toastContainer'),
};

// ============================================================================
// UTILITÁRIOS
// ============================================================================
const textEncoder = new TextEncoder();

function getByteSize(str) {
  return textEncoder.encode(str || '').length;
}

function formatByteCounter(bytes) {
  if (bytes < 1024) return `${bytes} B / 50 KB`;
  return `${(bytes / 1024).toFixed(1)} KB / 50 KB`;
}

function isUrl(text) {
  const trimmed = text.trim();
  if (!/^https?:\/\/[^\s]+$/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function looksLikeCode(text) {
  const trimmed = text.trim();
  if (isUrl(trimmed)) return false;
  const codePatterns = [
    /^\s*(const|let|var|function|import|export|class|def|SELECT|INSERT|curl|git|npm|npx|docker|ssh)\b/m,
    /[{}\[\]];?\s*$/m,
    /=>/,
    /<\/?[a-z][\s\S]*>/i,
  ];
  return codePatterns.some((rx) => rx.test(trimmed));
}

function detectContentType(text, manualType = 'AUTO') {
  if (manualType && manualType !== 'AUTO') return manualType;
  const trimmed = text.trim();
  if (isUrl(trimmed)) return 'LINK';
  if (trimmed.includes('\n') || trimmed.length > 180) return 'NOTA';
  return 'TEXTO';
}

function formatCodeDisplay(code6) {
  const clean = String(code6).replace(/\D/g, '').slice(0, 6);
  if (clean.length <= 3) return clean;
  return `${clean.slice(0, 3)}-${clean.slice(3)}`;
}

function generateSixDigitCode() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  const num = 100000 + (arr[0] % 900000);
  return String(num);
}

function buildDropUrl(code6) {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('code', code6);
  return url.toString();
}

function formatRelativeTime(timestampMs) {
  if (!timestampMs) return 'agora';
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 15) return 'agora';
  if (diffSec < 60) return `há ${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `há ${diffMin} min`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `há ${diffHr}h`;
  const diffDays = Math.floor(diffHr / 24);
  return `há ${diffDays}d`;
}

function formatCountdown(msRemaining) {
  const totalSec = Math.max(0, Math.floor(msRemaining / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (hrs > 0) return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
  return `${pad(mins)}:${pad(secs)}`;
}

async function copyToClipboard(text, successMsg = 'Copiado para a área de transferência!') {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast(successMsg, 'success');
    return true;
  } catch {
    showToast('Não foi possível copiar automaticamente.', 'error');
    return false;
  }
}

function showToast(message, variant = 'default') {
  const toast = document.createElement('div');
  toast.className = `toast ${variant !== 'default' ? `toast-${variant}` : ''}`;
  toast.textContent = message;
  els.toastContainer.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(8px)';
    toast.style.transition = 'opacity 0.2s ease, transform 0.2s ease';
    setTimeout(() => toast.remove(), 220);
  }, 2800);
}

function getInitials(nameOrEmail) {
  if (!nameOrEmail) return 'PF';
  const clean = nameOrEmail.trim();
  const parts = clean.split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

// ============================================================================
// CAMADA DE DADOS: MODO DEMO LOCAL (quando Firebase ainda não foi configurado)
// ============================================================================
const DEMO_KEYS = {
  user: 'passafacil_demo_user',
  items: 'passafacil_demo_items',
  drops: 'passafacil_demo_drops',
};

const demoStore = {
  getUser() {
    try {
      return JSON.parse(localStorage.getItem(DEMO_KEYS.user) || 'null');
    } catch {
      return null;
    }
  },
  setUser(user) {
    if (user) localStorage.setItem(DEMO_KEYS.user, JSON.stringify(user));
    else localStorage.removeItem(DEMO_KEYS.user);
  },
  getItems() {
    try {
      return JSON.parse(localStorage.getItem(DEMO_KEYS.items) || '[]');
    } catch {
      return [];
    }
  },
  saveItems(items) {
    localStorage.setItem(DEMO_KEYS.items, JSON.stringify(items));
  },
  getDrops() {
    try {
      return JSON.parse(localStorage.getItem(DEMO_KEYS.drops) || '{}');
    } catch {
      return {};
    }
  },
  saveDrops(drops) {
    localStorage.setItem(DEMO_KEYS.drops, JSON.stringify(drops));
  },
};

function seedDemoItemsIfNeeded() {
  const existing = demoStore.getItems();
  if (existing.length > 0) return;
  const now = Date.now();
  demoStore.saveItems([
    {
      id: 'demo-1',
      content: 'https://firebase.google.com/docs/firestore/ttl',
      type: 'LINK',
      createdAtMs: now - 120000,
    },
    {
      id: 'demo-2',
      content: 'const codigo = "842-190";\nconsole.log("PassaFácil ativo!");',
      type: 'TEXTO',
      createdAtMs: now - 480000,
    },
  ]);
}

// ============================================================================
// AUTENTICAÇÃO (FIREBASE AUTH + FALLBACK DEMO)
// ============================================================================
function handleAuthChange(user) {
  state.user = user;
  updateAccountUI();
  updatePanelsVisibility();

  if (state.unsubscribeItems) {
    state.unsubscribeItems();
    state.unsubscribeItems = null;
  }

  if (user) {
    subscribePersonalItems(user.uid);
  } else {
    state.items = [];
    renderPersonalItems();
  }
}

async function signInWithGoogleHandler() {
  if (IS_DEMO_MODE) {
    const demoUser = {
      uid: 'demo-user-01',
      displayName: 'Usuário Demo',
      email: 'demo@passafacil.app',
      photoURL: null,
    };
    demoStore.setUser(demoUser);
    seedDemoItemsIfNeeded();
    handleAuthChange(demoUser);
    closeModal('authModal');
    showToast('Conectado no Modo Demonstração!', 'accent');
    return;
  }

  try {
    const provider = new GoogleAuthProvider();
    await signInWithPopup(auth, provider);
    closeModal('authModal');
    showToast('Login com Google realizado!', 'success');
  } catch (err) {
    console.error('Erro no login Google:', err);
    showToast(mapAuthError(err.code), 'error');
  }
}

async function signInWithEmailHandler(email, password, isSignUp = false) {
  if (IS_DEMO_MODE) {
    const demoUser = {
      uid: 'demo-user-01',
      displayName: email.split('@')[0],
      email,
      photoURL: null,
    };
    demoStore.setUser(demoUser);
    seedDemoItemsIfNeeded();
    handleAuthChange(demoUser);
    closeModal('authModal');
    showToast('Conectado no Modo Demonstração!', 'accent');
    return;
  }

  try {
    if (isSignUp) {
      await createUserWithEmailAndPassword(auth, email, password);
      showToast('Conta criada e conectada!', 'success');
    } else {
      await signInWithEmailAndPassword(auth, email, password);
      showToast('Bem-vindo de volta!', 'success');
    }
    closeModal('authModal');
  } catch (err) {
    console.error('Erro na autenticação por e-mail:', err);
    showToast(mapAuthError(err.code), 'error');
  }
}

async function signOutHandler() {
  if (IS_DEMO_MODE) {
    demoStore.setUser(null);
    handleAuthChange(null);
    closeModal('authModal');
    showToast('Você saiu da conta.');
    return;
  }

  try {
    await signOut(auth);
    closeModal('authModal');
    showToast('Você saiu da conta.');
  } catch (err) {
    console.error('Erro ao sair:', err);
    showToast('Erro ao sair da conta.', 'error');
  }
}

function mapAuthError(code) {
  const map = {
    'auth/invalid-credential': 'E-mail ou senha incorretos.',
    'auth/user-not-found': 'Conta não encontrada.',
    'auth/wrong-password': 'Senha incorreta.',
    'auth/email-already-in-use': 'Este e-mail já está em uso.',
    'auth/weak-password': 'A senha deve ter pelo menos 6 caracteres.',
    'auth/popup-closed-by-user': 'Login cancelado.',
    'auth/unauthorized-domain': 'Domínio não autorizado no Firebase Auth.',
  };
  return map[code] || 'Não foi possível autenticar. Tente novamente.';
}

// ============================================================================
// MODO PESSOAL — /users/{uid}/items/{itemId}
// ============================================================================
function subscribePersonalItems(uid) {
  if (IS_DEMO_MODE) {
    const syncLocal = () => {
      state.items = demoStore
        .getItems()
        .sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
      renderPersonalItems();
    };
    syncLocal();
    window.addEventListener('storage', syncLocal);
    state.unsubscribeItems = () => window.removeEventListener('storage', syncLocal);
    return;
  }

  const itemsRef = collection(db, 'users', uid, 'items');
  const q = query(itemsRef, orderBy('createdAt', 'desc'), limit(50));

  state.unsubscribeItems = onSnapshot(
    q,
    (snapshot) => {
      state.items = snapshot.docs.map((docSnap) => {
        const data = docSnap.data();
        const createdAtMs = data.createdAt?.toMillis
          ? data.createdAt.toMillis()
          : Date.now();
        return {
          id: docSnap.id,
          content: data.content || '',
          type: data.type || 'TEXTO',
          createdAtMs,
        };
      });
      renderPersonalItems();
    },
    (err) => {
      console.error('Erro no onSnapshot:', err);
      showToast('Erro ao sincronizar itens do Firestore.', 'error');
    }
  );
}

async function addPersonalItem(content, manualType) {
  if (!state.user) {
    openModal('authModal');
    return;
  }

  const trimmed = content.trim();
  if (!trimmed) return;

  const bytes = getByteSize(trimmed);
  if (bytes >= MAX_BYTES) {
    showToast('Conteúdo excede o limite de 50 KB.', 'error');
    return;
  }

  const type = detectContentType(trimmed, manualType);

  if (IS_DEMO_MODE) {
    const items = demoStore.getItems();
    items.unshift({
      id: `demo-${Date.now()}`,
      content: trimmed,
      type,
      createdAtMs: Date.now(),
    });
    demoStore.saveItems(items.slice(0, 50));
    state.items = items;
    renderPersonalItems();
    showToast('Enviado para sua área de transferência!', 'success');
    return;
  }

  try {
    await addDoc(collection(db, 'users', state.user.uid, 'items'), {
      content: trimmed,
      type,
      createdAt: serverTimestamp(),
    });
    showToast('Sincronizado com seus dispositivos!', 'success');
  } catch (err) {
    console.error('Erro ao salvar item:', err);
    showToast('Erro ao enviar item. Verifique as regras do Firestore.', 'error');
  }
}

async function deletePersonalItem(itemId) {
  if (!state.user) return;

  if (IS_DEMO_MODE) {
    const items = demoStore.getItems().filter((it) => it.id !== itemId);
    demoStore.saveItems(items);
    state.items = items;
    renderPersonalItems();
    showToast('Item excluído.');
    return;
  }

  try {
    await deleteDoc(doc(db, 'users', state.user.uid, 'items', itemId));
    showToast('Item excluído.');
  } catch (err) {
    console.error('Erro ao excluir item:', err);
    showToast('Erro ao excluir item.', 'error');
  }
}

// ============================================================================
// ENTREGA SEGURA — /drops/{code6Digits}
// ============================================================================
async function createSafeDrop(content, ttlMinutes, burnAfterReading) {
  if (!state.user) {
    openModal('authModal');
    showToast('Faça login para gerar uma Entrega Segura.', 'accent');
    return;
  }

  const trimmed = content.trim();
  if (!trimmed) return;

  if (getByteSize(trimmed) >= MAX_BYTES) {
    showToast('Conteúdo excede o limite de 50 KB.', 'error');
    return;
  }

  const code = generateSixDigitCode();
  const type = detectContentType(trimmed, 'AUTO');
  const expiresAtMs = Date.now() + ttlMinutes * 60 * 1000;

  if (IS_DEMO_MODE) {
    const drops = demoStore.getDrops();
    drops[code] = {
      content: trimmed,
      type,
      createdAtMs: Date.now(),
      expiresAtMs,
      burnAfterReading,
      ownerUid: state.user.uid,
    };
    demoStore.saveDrops(drops);
    setActiveDrop({ code, content: trimmed, type, expiresAtMs, burnAfterReading });
    showToast(`Código ${formatCodeDisplay(code)} gerado!`, 'success');
    return;
  }

  try {
    await setDoc(doc(db, 'drops', code), {
      content: trimmed,
      type,
      createdAt: serverTimestamp(),
      expiresAt: Timestamp.fromMillis(expiresAtMs),
      burnAfterReading: Boolean(burnAfterReading),
      ownerUid: state.user.uid,
    });

    setActiveDrop({ code, content: trimmed, type, expiresAtMs, burnAfterReading });
    showToast(`Código ${formatCodeDisplay(code)} gerado!`, 'success');
  } catch (err) {
    console.error('Erro ao criar Entrega Segura:', err);
    showToast('Erro ao criar Entrega Segura. Verifique as regras do Firestore.', 'error');
  }
}

async function receiveSafeDrop(rawCode) {
  const cleanCode = String(rawCode || '').replace(/\D/g, '');
  if (cleanCode.length !== 6) {
    showToast('Digite um código válido de 6 dígitos.', 'error');
    return;
  }

  els.receiveCodeBtn.disabled = true;
  els.receiveCodeBtn.textContent = 'Buscando...';

  try {
    let dropData = null;

    if (IS_DEMO_MODE) {
      const drops = demoStore.getDrops();
      const candidate = drops[cleanCode];
      if (!candidate || Date.now() >= candidate.expiresAtMs) {
        if (candidate) {
          delete drops[cleanCode];
          demoStore.saveDrops(drops);
        }
        showToast('Código inválido, expirado ou já autodestruído.', 'error');
        return;
      }
      dropData = candidate;

      if (candidate.burnAfterReading) {
        delete drops[cleanCode];
        demoStore.saveDrops(drops);
        if (state.activeDrop && state.activeDrop.code === cleanCode) {
          clearActiveDropUI();
        }
      }
    } else {
      const dropRef = doc(db, 'drops', cleanCode);
      const snap = await getDoc(dropRef);

      if (!snap.exists()) {
        showToast('Código não encontrado ou já autodestruído.', 'error');
        return;
      }

      const data = snap.data();
      const expiresAtMs = data.expiresAt?.toMillis ? data.expiresAt.toMillis() : 0;
      if (expiresAtMs && Date.now() >= expiresAtMs) {
        showToast('Este código já expirou.', 'error');
        return;
      }

      dropData = {
        content: data.content,
        type: data.type || 'TEXTO',
        burnAfterReading: Boolean(data.burnAfterReading),
      };

      // Autodestruir imediatamente após leitura se ativado
      if (dropData.burnAfterReading) {
        try {
          await deleteDoc(dropRef);
        } catch (delErr) {
          console.warn('Falha ao autodestruir documento:', delErr);
        }
        if (state.activeDrop && state.activeDrop.code === cleanCode) {
          clearActiveDropUI();
        }
      }
    }

    renderReceivedDrop(dropData);
    showToast(
      dropData.burnAfterReading
        ? 'Conteúdo aberto e autodestruído do servidor!'
        : 'Entrega Segura aberta com sucesso!',
      'success'
    );
  } catch (err) {
    console.error('Erro ao abrir Entrega Segura:', err);
    if (err.code === 'permission-denied') {
      showToast('Código expirado ou inválido.', 'error');
    } else {
      showToast('Não foi possível recuperar a entrega.', 'error');
    }
  } finally {
    els.receiveCodeBtn.disabled = false;
    els.receiveCodeBtn.textContent = 'Abrir';
  }
}

async function revokeActiveDrop() {
  if (!state.activeDrop) return;
  const code = state.activeDrop.code;

  if (IS_DEMO_MODE) {
    const drops = demoStore.getDrops();
    delete drops[code];
    demoStore.saveDrops(drops);
    clearActiveDropUI();
    showToast('Entrega revogada e destruída.');
    return;
  }

  try {
    await deleteDoc(doc(db, 'drops', code));
    clearActiveDropUI();
    showToast('Entrega revogada e destruída.');
  } catch (err) {
    console.error('Erro ao revogar entrega:', err);
    showToast('Erro ao revogar entrega.', 'error');
  }
}

// ============================================================================
// RENDERIZAÇÃO DE INTERFACE
// ============================================================================
function setMode(mode) {
  state.mode = mode;
  const isPersonal = mode === 'personal';

  els.tabPersonal.classList.toggle('active', isPersonal);
  els.tabPersonal.setAttribute('aria-selected', String(isPersonal));
  els.tabSafeDrop.classList.toggle('active', !isPersonal);
  els.tabSafeDrop.setAttribute('aria-selected', String(!isPersonal));

  els.panelPersonal.classList.toggle('hidden', !isPersonal);
  els.panelSafeDrop.classList.toggle('hidden', isPersonal);
}

function updateAccountUI() {
  const user = state.user;

  if (!user) {
    els.accountLabel.textContent = 'Entrar';
    els.accountAvatar.innerHTML = `
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
        <circle cx="12" cy="7" r="4" />
      </svg>`;
    els.authModalSignedOut.classList.remove('hidden');
    els.authModalSignedIn.classList.add('hidden');
    return;
  }

  const displayName = user.displayName || user.email?.split('@')[0] || 'Conta';
  els.accountLabel.textContent = displayName.split(' ')[0];

  if (user.photoURL) {
    els.accountAvatar.innerHTML = `<img src="${user.photoURL}" alt="" referrerpolicy="no-referrer" />`;
    els.profileAvatarLg.innerHTML = `<img src="${user.photoURL}" alt="" referrerpolicy="no-referrer" />`;
  } else {
    const initials = getInitials(displayName);
    els.accountAvatar.textContent = initials;
    els.profileAvatarLg.textContent = initials;
  }

  els.profileName.textContent = displayName;
  els.profileEmail.textContent = user.email || '';
  els.profileBackendMode.textContent = IS_DEMO_MODE
    ? 'Demonstração Local (localStorage)'
    : 'Firebase Firestore (Spark)';

  els.authModalSignedOut.classList.add('hidden');
  els.authModalSignedIn.classList.remove('hidden');
}

function updatePanelsVisibility() {
  const isAuthed = Boolean(state.user);
  els.personalAuthGate.classList.toggle('hidden', isAuthed);
  els.personalAuthedContent.classList.toggle('hidden', !isAuthed);
  els.dropAuthNotice.classList.toggle('hidden', isAuthed);
  els.createDropSubmitBtn.disabled = !isAuthed;
}

function renderPersonalItems() {
  const count = state.items.length;
  els.personalItemCount.textContent = `${count} ${count === 1 ? 'item' : 'itens'}`;
  els.personalEmptyState.classList.toggle('hidden', count > 0);
  els.personalItemsList.innerHTML = '';

  const fragment = document.createDocumentFragment();

  for (const item of state.items) {
    const card = document.createElement('article');
    card.className = 'item-card';

    // Meta row (tag + relative time)
    const meta = document.createElement('div');
    meta.className = 'item-meta';

    const tag = document.createElement('span');
    const typeLower = (item.type || 'TEXTO').toLowerCase();
    tag.className = `tag tag-${typeLower}`;
    tag.textContent = item.type || 'TEXTO';

    const time = document.createElement('span');
    time.className = 'item-time';
    time.dataset.ts = String(item.createdAtMs || Date.now());
    time.textContent = formatRelativeTime(item.createdAtMs);

    meta.append(tag, time);

    // Content body
    const body = document.createElement('div');
    body.className = 'item-content';
    if (item.type === 'LINK' && isUrl(item.content)) {
      const link = document.createElement('a');
      link.href = item.content.trim();
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = item.content.trim();
      body.appendChild(link);
    } else {
      if (looksLikeCode(item.content)) {
        body.classList.add('is-code');
      }
      body.textContent = item.content;
    }

    // Actions row
    const actions = document.createElement('div');
    actions.className = 'item-actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'item-action-btn copy-primary';
    copyBtn.innerHTML = `
      <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
      </svg>
      <span>Copiar</span>`;
    copyBtn.addEventListener('click', () => copyToClipboard(item.content));

    const dropBtn = document.createElement('button');
    dropBtn.type = 'button';
    dropBtn.className = 'item-action-btn';
    dropBtn.innerHTML = `
      <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      </svg>
      <span>Gerar Entrega Segura</span>`;
    dropBtn.addEventListener('click', () => {
      els.dropContentInput.value = item.content;
      updateByteCounter(els.dropContentInput, els.dropByteCounter);
      setMode('safedrop');
      els.dropContentInput.focus();
      els.dropContentInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
      showToast('Conteúdo pronto para gerar código seguro!', 'accent');
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'item-action-btn delete-btn';
    delBtn.title = 'Excluir item';
    delBtn.setAttribute('aria-label', 'Excluir item');
    delBtn.innerHTML = `
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polyline points="3 6 5 6 21 6" />
        <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
        <path d="M10 11v6" />
        <path d="M14 11v6" />
      </svg>`;
    delBtn.addEventListener('click', () => deletePersonalItem(item.id));

    actions.append(copyBtn, dropBtn, delBtn);
    card.append(meta, body, actions);
    fragment.appendChild(card);
  }

  els.personalItemsList.appendChild(fragment);
}

function setActiveDrop(drop) {
  state.activeDrop = drop;
  els.activeDropCode.textContent = formatCodeDisplay(drop.code);
  els.activeDropTypeBadge.textContent = drop.type || 'TEXTO';
  els.activeDropBurnBadge.classList.toggle('hidden', !drop.burnAfterReading);
  els.activeDropCard.classList.remove('hidden');

  startDropCountdown();
  els.activeDropCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function startDropCountdown() {
  if (state.countdownTimer) clearInterval(state.countdownTimer);

  const tick = () => {
    if (!state.activeDrop) {
      clearInterval(state.countdownTimer);
      return;
    }
    const remaining = state.activeDrop.expiresAtMs - Date.now();
    if (remaining <= 0) {
      clearActiveDropUI();
      showToast('A Entrega Segura expirou.');
      return;
    }
    els.countdownText.textContent = formatCountdown(remaining);
  };

  tick();
  state.countdownTimer = setInterval(tick, 1000);
}

function clearActiveDropUI() {
  state.activeDrop = null;
  if (state.countdownTimer) {
    clearInterval(state.countdownTimer);
    state.countdownTimer = null;
  }
  els.activeDropCard.classList.add('hidden');
}

function renderReceivedDrop(dropData) {
  const type = dropData.type || 'TEXTO';
  els.receivedTypeTag.textContent = type;
  els.receivedTypeTag.className = `tag tag-${type.toLowerCase()}`;
  els.receivedBurnNotice.classList.toggle('hidden', !dropData.burnAfterReading);

  els.receivedContentText.textContent = dropData.content;
  els.receivedContentText.classList.toggle('is-code', looksLikeCode(dropData.content));

  const linkValid = isUrl(dropData.content);
  els.openReceivedLinkBtn.classList.toggle('hidden', !linkValid);
  if (linkValid) {
    els.openReceivedLinkBtn.href = dropData.content.trim();
  }

  els.receivedResultBox.classList.remove('hidden');
}

function renderQrCodeModal() {
  if (!state.activeDrop) return;
  const dropUrl = buildDropUrl(state.activeDrop.code);
  els.qrModalCodeText.textContent = formatCodeDisplay(state.activeDrop.code);
  els.qrCanvasContainer.innerHTML = '';

  if (typeof window.qrcode === 'function') {
    const qr = window.qrcode(0, 'M');
    qr.addData(dropUrl);
    qr.make();
    els.qrCanvasContainer.innerHTML = qr.createSvgTag({ scalable: true, margin: 1 });
  } else {
    els.qrCanvasContainer.innerHTML = `<p class="muted-text" style="color:#0F172A">QR Code indisponível offline. Use o código ${formatCodeDisplay(state.activeDrop.code)}.</p>`;
  }

  openModal('qrModal');
}

function updateByteCounter(textarea, counterEl) {
  const bytes = getByteSize(textarea.value);
  counterEl.textContent = formatByteCounter(bytes);
  counterEl.classList.toggle('over-limit', bytes >= MAX_BYTES);
}

function updateOnlineStatus() {
  const online = navigator.onLine;
  els.statusBadge.classList.toggle('offline', !online);
  els.statusText.textContent = online ? 'PC ↔ Celular • Online' : 'Modo Offline';
}

// ============================================================================
// MODAIS
// ============================================================================
function openModal(id) {
  const el = $(id);
  if (el) el.classList.remove('hidden');
}

function closeModal(id) {
  const el = $(id);
  if (el) el.classList.add('hidden');
}

// ============================================================================
// EVENTOS E INICIALIZAÇÃO
// ============================================================================
function bindEvents() {
  // Online/Offline
  window.addEventListener('online', updateOnlineStatus);
  window.addEventListener('offline', updateOnlineStatus);

  // Fechar banner Demo
  els.dismissDemoBanner.addEventListener('click', () => {
    els.demoBanner.classList.add('hidden');
  });

  // Seletor Segmentado
  els.tabPersonal.addEventListener('click', () => setMode('personal'));
  els.tabSafeDrop.addEventListener('click', () => setMode('safedrop'));

  // Botões de Conta / Auth
  els.accountBtn.addEventListener('click', () => openModal('authModal'));
  els.gateSignInBtn.addEventListener('click', () => openModal('authModal'));
  els.dropSignInBtn.addEventListener('click', () => openModal('authModal'));
  els.gateGoToReceiveBtn.addEventListener('click', () => {
    setMode('safedrop');
    els.receiveCodeInput.focus();
  });

  els.googleSignInBtn.addEventListener('click', signInWithGoogleHandler);
  els.emailAuthForm.addEventListener('submit', (e) => {
    e.preventDefault();
    signInWithEmailHandler(els.authEmail.value.trim(), els.authPassword.value, false);
  });
  els.emailSignUpBtn.addEventListener('click', () => {
    if (!els.authEmail.reportValidity() || !els.authPassword.reportValidity()) return;
    signInWithEmailHandler(els.authEmail.value.trim(), els.authPassword.value, true);
  });
  els.signOutBtn.addEventListener('click', signOutHandler);

  // Fechar Modais (botão X ou clique no backdrop)
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });
  [els.authModal, els.qrModal].forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.classList.add('hidden');
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeModal('authModal');
      closeModal('qrModal');
    }
  });

  // Modo Pessoal: seleção de tipo
  document.querySelectorAll('.type-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      document.querySelectorAll('.type-pill').forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');
      state.selectedType = pill.dataset.type;
    });
  });

  // Modo Pessoal: contador de bytes + Ctrl/Cmd+Enter
  els.personalInput.addEventListener('input', () => {
    updateByteCounter(els.personalInput, els.personalByteCounter);
  });
  els.personalInput.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      els.personalComposerForm.requestSubmit();
    }
  });

  // Modo Pessoal: colar da área de transferência
  els.pasteClipboardBtn.addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text) {
        showToast('Área de transferência vazia.');
        return;
      }
      els.personalInput.value = text;
      updateByteCounter(els.personalInput, els.personalByteCounter);
      els.personalInput.focus();
      showToast('Texto colado!');
    } catch {
      showToast('Permita acesso à área de transferência ou cole manualmente (Ctrl+V).', 'error');
    }
  });

  // Modo Pessoal: enviar item
  els.personalComposerForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const content = els.personalInput.value;
    if (!content.trim()) return;
    els.personalSendBtn.disabled = true;
    await addPersonalItem(content, state.selectedType);
    els.personalSendBtn.disabled = false;
    els.personalInput.value = '';
    updateByteCounter(els.personalInput, els.personalByteCounter);
  });

  // Entrega Segura: seletor de validade (10 min, 1h, 24h)
  document.querySelectorAll('.ttl-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.ttl-btn').forEach((b) => {
        b.classList.remove('active');
        b.setAttribute('aria-checked', 'false');
      });
      btn.classList.add('active');
      btn.setAttribute('aria-checked', 'true');
      state.selectedTtlMinutes = Number(btn.dataset.ttl);
    });
  });

  // Entrega Segura: contador de bytes & criar código
  els.dropContentInput.addEventListener('input', () => {
    updateByteCounter(els.dropContentInput, els.dropByteCounter);
  });

  els.createDropForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const content = els.dropContentInput.value;
    if (!content.trim()) return;
    els.createDropSubmitBtn.disabled = true;
    await createSafeDrop(content, state.selectedTtlMinutes, els.burnAfterReadingToggle.checked);
    els.createDropSubmitBtn.disabled = !state.user;
    if (state.activeDrop) {
      els.dropContentInput.value = '';
      updateByteCounter(els.dropContentInput, els.dropByteCounter);
    }
  });

  // Entrega Segura: ações do cartão ativo
  const copyCodeHandler = () => {
    if (!state.activeDrop) return;
    copyToClipboard(formatCodeDisplay(state.activeDrop.code), 'Código copiado!');
  };
  els.copyCodeShowcase.addEventListener('click', copyCodeHandler);
  els.copyCodeShowcase.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      copyCodeHandler();
    }
  });

  els.copyDropLinkBtn.addEventListener('click', () => {
    if (!state.activeDrop) return;
    copyToClipboard(buildDropUrl(state.activeDrop.code), 'Link seguro copiado!');
  });

  els.showQrCodeBtn.addEventListener('click', renderQrCodeModal);

  els.qrCopyLinkBtn.addEventListener('click', () => {
    if (!state.activeDrop) return;
    copyToClipboard(buildDropUrl(state.activeDrop.code), 'Link direto copiado!');
  });

  els.revokeActiveDropBtn.addEventListener('click', revokeActiveDrop);

  // Receber com Código: formatação automática 842-190
  els.receiveCodeInput.addEventListener('input', (e) => {
    const formatted = formatCodeDisplay(e.target.value);
    e.target.value = formatted;
  });

  els.receiveCodeForm.addEventListener('submit', (e) => {
    e.preventDefault();
    receiveSafeDrop(els.receiveCodeInput.value);
  });

  els.copyReceivedBtn.addEventListener('click', () => {
    copyToClipboard(els.receivedContentText.textContent, 'Conteúdo copiado!');
  });

  els.clearReceivedBtn.addEventListener('click', () => {
    els.receivedResultBox.classList.add('hidden');
    els.receivedContentText.textContent = '';
    els.receiveCodeInput.value = '';
  });

  // Instalação PWA Android (beforeinstallprompt)
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    els.installPwaBtn.classList.remove('hidden');
  });

  els.installPwaBtn.addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    const { outcome } = await state.deferredInstallPrompt.userChoice;
    if (outcome === 'accepted') {
      showToast('PassaFácil instalado!', 'success');
    }
    state.deferredInstallPrompt = null;
    els.installPwaBtn.classList.add('hidden');
  });
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('./sw.js')
        .catch((err) => console.warn('Service Worker não registrado:', err));
    });
  }
}

function checkUrlCodeParam() {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('code');
  if (!code) return;

  const clean = code.replace(/\D/g, '').slice(0, 6);
  if (clean.length === 6) {
    setMode('safedrop');
    els.receiveCodeInput.value = formatCodeDisplay(clean);
    receiveSafeDrop(clean);
  }
}

function startRelativeTimeUpdater() {
  state.relativeTimeTimer = setInterval(() => {
    document.querySelectorAll('.item-time[data-ts]').forEach((el) => {
      el.textContent = formatRelativeTime(Number(el.dataset.ts));
    });
  }, 30000);
}

// Inicialização principal
function init() {
  updateOnlineStatus();
  bindEvents();
  registerServiceWorker();
  startRelativeTimeUpdater();

  if (IS_DEMO_MODE) {
    els.demoBanner.classList.remove('hidden');
    handleAuthChange(demoStore.getUser());
  } else {
    onAuthStateChanged(auth, (user) => handleAuthChange(user));
  }

  checkUrlCodeParam();
}

init();
