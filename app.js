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
 *         && request.resource.data.content.toUtf8().size() > 0
 *         && request.resource.data.content.toUtf8().size() < 51200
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
  signInWithRedirect,
  getRedirectResult,
  signOut,
  onAuthStateChanged,
} from 'https://www.gstatic.com/firebasejs/11.3.1/firebase-auth.js';
import {
  getFirestore,
  collection,
  doc,
  addDoc,
  setDoc,
  updateDoc,
  getDoc,
  deleteDoc,
  query,
  orderBy,
  limit,
  onSnapshot,
  serverTimestamp,
  Timestamp,
} from 'https://www.gstatic.com/firebasejs/11.3.1/firebase-firestore.js';
import {
  MAX_BYTES,
  getByteSize,
  formatByteCounter,
  formatFileSize,
  getFileEmoji,
  isUrl,
  looksLikeCode,
  detectContentType,
  formatCodeDisplay,
  generateSixDigitCode,
  buildDropUrl,
  formatRelativeTime,
  formatCountdown,
  getInitials,
  mapAuthError,
} from './utils.js';
import { createP2pSender, createP2pReceiver } from './p2p.js';

// ============================================================================
// CONFIGURAÇÃO DO FIREBASE
// Carregada de ./firebase-config.js (gerado no deploy via GitHub Actions Secret
// e ignorado no Git para evitar alertas de Secret Scanning).
// ============================================================================
let firebaseConfig = null;
try {
  const cfgModule = await import('./firebase-config.js');
  firebaseConfig = cfgModule.firebaseConfig || null;
} catch {
  firebaseConfig = null;
}

const ALLOWED_OWNER_EMAIL = 'sergiovictor10.sv10@gmail.com';
const IS_DEMO_MODE =
  !firebaseConfig ||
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
const DEVICE_ID =
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `dev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const state = {
  mode: 'personal', // 'personal' | 'safedrop'
  dropSubMode: 'text', // 'text' | 'file'
  user: null,
  selectedType: 'AUTO',
  selectedTtlMinutes: 10,
  selectedPersonalFile: null,
  selectedP2pFile: null,
  items: [],
  unsubscribeItems: null,
  personalP2pDocs: [],
  unsubscribePersonalP2p: null,
  personalP2pSenders: new Map(),
  personalP2pReceivers: new Map(),
  activeDrop: null, // { code, content, type, expiresAtMs, burnAfterReading, isP2p, fileName, fileSize }
  p2pSender: null, // { session, unsubscribe, code }
  p2pReceiver: null, // { session, blobUrl, fileName }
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
  personalFileInput: $('personalFileInput'),
  personalTextGroup: $('personalTextGroup'),
  personalInput: $('personalInput'),
  personalAttachBtn: $('personalAttachBtn'),
  personalFileGroup: $('personalFileGroup'),
  personalFileIcon: $('personalFileIcon'),
  personalFileName: $('personalFileName'),
  personalFileMeta: $('personalFileMeta'),
  personalClearFileBtn: $('personalClearFileBtn'),
  personalTypePills: $('personalTypePills'),
  personalByteCounter: $('personalByteCounter'),
  pasteClipboardBtn: $('pasteClipboardBtn'),
  personalSendBtn: $('personalSendBtn'),
  personalSendLabel: $('personalSendLabel'),
  personalItemCount: $('personalItemCount'),
  personalP2pList: $('personalP2pList'),
  personalItemsList: $('personalItemsList'),
  personalEmptyState: $('personalEmptyState'),

  activeDropCard: $('activeDropCard'),
  activeDropStatusLabel: $('activeDropStatusLabel'),
  activeDropCodeLabel: $('activeDropCodeLabel'),
  activeDropCode: $('activeDropCode'),
  activeDropHint: $('activeDropHint'),
  activeDropProgressWrap: $('activeDropProgressWrap'),
  activeDropProgressLabel: $('activeDropProgressLabel'),
  activeDropProgressPct: $('activeDropProgressPct'),
  activeDropProgressBar: $('activeDropProgressBar'),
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
  receivedContentText: $('receivedContentText'),
  copyReceivedBtn: $('copyReceivedBtn'),
  openReceivedLinkBtn: $('openReceivedLinkBtn'),
  clearReceivedBtn: $('clearReceivedBtn'),

  receivedFileBox: $('receivedFileBox'),
  rxFileIcon: $('rxFileIcon'),
  rxFileName: $('rxFileName'),
  rxFileMeta: $('rxFileMeta'),
  rxFileStatus: $('rxFileStatus'),
  rxFilePct: $('rxFilePct'),
  rxFileBar: $('rxFileBar'),
  rxDownloadBtn: $('rxDownloadBtn'),
  clearReceivedFileBtn: $('clearReceivedFileBtn'),

  createDropSection: $('createDropSection'),
  createDropForm: $('createDropForm'),
  dropTextGroup: $('dropTextGroup'),
  dropContentInput: $('dropContentInput'),
  dropByteCounter: $('dropByteCounter'),
  burnAfterReadingToggle: $('burnAfterReadingToggle'),
  createDropSubmitBtn: $('createDropSubmitBtn'),
  createDropSubmitLabel: $('createDropSubmitLabel'),

  p2pFileInput: $('p2pFileInput'),
  p2pAttachBtn: $('p2pAttachBtn'),
  p2pSelectedGroup: $('p2pSelectedGroup'),
  p2pSelectedFileBox: $('p2pSelectedFileBox'),
  p2pSelectedFileIcon: $('p2pSelectedFileIcon'),
  p2pSelectedFileName: $('p2pSelectedFileName'),
  p2pSelectedFileMeta: $('p2pSelectedFileMeta'),
  p2pClearFileBtn: $('p2pClearFileBtn'),

  authModal: $('authModal'),
  authModalSignedOut: $('authModalSignedOut'),
  authModalSignedIn: $('authModalSignedIn'),
  googleSignInBtn: $('googleSignInBtn'),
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
// UTILITÁRIOS DE INTERFACE (DOM / Clipboard / Toast)
// ============================================================================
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

  const text = document.createElement('span');
  text.className = 'toast-message';
  text.textContent = message;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'toast-close';
  closeBtn.setAttribute('aria-label', 'Fechar notificação');
  closeBtn.textContent = '×';

  let closed = false;
  const dismiss = () => {
    if (closed) return;
    closed = true;
    clearTimeout(autoTimer);
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(8px)';
    toast.style.transition = 'opacity 0.2s ease, transform 0.2s ease';
    setTimeout(() => toast.remove(), 220);
  };

  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    dismiss();
  });
  toast.addEventListener('click', dismiss);

  toast.append(text, closeBtn);
  els.toastContainer.appendChild(toast);

  const autoTimer = setTimeout(dismiss, 3200);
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
  if (
    !IS_DEMO_MODE &&
    user &&
    (user.email || '').toLowerCase() !== ALLOWED_OWNER_EMAIL.toLowerCase()
  ) {
    signOut(auth).catch(() => {});
    state.user = null;
    updateAccountUI();
    updatePanelsVisibility();
    showToast('Acesso restrito: este app é exclusivo da conta autorizada.', 'error');
    return;
  }

  state.user = user;
  updateAccountUI();
  updatePanelsVisibility();

  if (state.unsubscribeItems) {
    state.unsubscribeItems();
    state.unsubscribeItems = null;
  }
  if (state.unsubscribePersonalP2p) {
    state.unsubscribePersonalP2p();
    state.unsubscribePersonalP2p = null;
  }

  if (user) {
    subscribePersonalItems(user.uid);
    subscribePersonalP2p(user.uid);
  } else {
    state.items = [];
    state.personalP2pDocs = [];
    cleanupAllPersonalP2p();
    renderPersonalItems();
    renderPersonalP2pList();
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

  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });

  try {
    const result = await signInWithPopup(auth, provider);
    if ((result.user?.email || '').toLowerCase() !== ALLOWED_OWNER_EMAIL.toLowerCase()) {
      await signOut(auth);
      closeModal('authModal');
      showToast('Acesso restrito: este app é exclusivo da conta autorizada.', 'error');
      return;
    }
    closeModal('authModal');
    showToast('Login com Google realizado!', 'success');
  } catch (err) {
    console.error('Erro no login Google:', err);
    if (
      err.code === 'auth/popup-blocked' ||
      err.code === 'auth/operation-not-supported-in-this-environment'
    ) {
      showToast(mapAuthError(err.code), 'accent');
      await signInWithRedirect(auth, provider);
      return;
    }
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
// MODO PESSOAL P2P — /users/{uid}/p2p/{sessionId} (1 clique entre seus aparelhos)
// ============================================================================
function cleanupAllPersonalP2p() {
  for (const entry of state.personalP2pSenders.values()) {
    try { entry.session?.close(); } catch {}
  }
  state.personalP2pSenders.clear();
  for (const entry of state.personalP2pReceivers.values()) {
    try { entry.session?.close(); } catch {}
    if (entry.blobUrl) {
      try { URL.revokeObjectURL(entry.blobUrl); } catch {}
    }
  }
  state.personalP2pReceivers.clear();
}

function setSelectedPersonalFile(file) {
  state.selectedPersonalFile = file || null;
  const hasFile = Boolean(file);

  els.personalTextGroup.classList.toggle('hidden', hasFile);
  els.personalFileGroup.classList.toggle('hidden', !hasFile);
  els.personalTypePills.classList.toggle('hidden', hasFile);
  els.pasteClipboardBtn.classList.toggle('hidden', hasFile);
  els.personalSendLabel.textContent = hasFile ? 'Enviar Arquivo (P2P)' : 'Enviar';

  if (file) {
    els.personalFileIcon.textContent = getFileEmoji(file.type, file.name);
    els.personalFileName.textContent = file.name;
    els.personalFileMeta.textContent = `${formatFileSize(file.size)} • Original sem compressão (P2P)`;
    els.personalByteCounter.textContent = 'P2P • Original';
    els.personalByteCounter.classList.remove('over-limit');
  } else {
    els.personalFileInput.value = '';
    updateByteCounter(els.personalInput, els.personalByteCounter);
  }
}

function subscribePersonalP2p(uid) {
  if (IS_DEMO_MODE) return;

  const p2pCol = collection(db, 'users', uid, 'p2p');
  const q = query(p2pCol, orderBy('createdAt', 'desc'), limit(10));

  state.unsubscribePersonalP2p = onSnapshot(
    q,
    (snapshot) => {
      const now = Date.now();
      const activeDocs = [];

      for (const docSnap of snapshot.docs) {
        const data = docSnap.data();
        const expiresAtMs = data.expiresAt?.toMillis ? data.expiresAt.toMillis() : 0;
        if (expiresAtMs && now >= expiresAtMs) continue;

        const item = {
          id: docSnap.id,
          offerSdp: data.offerSdp,
          answerSdp: data.answerSdp || null,
          fileName: data.fileName || 'arquivo',
          fileSize: data.fileSize || 0,
          fileType: data.fileType || 'application/octet-stream',
          senderDeviceId: data.senderDeviceId || '',
          createdAtMs: data.createdAt?.toMillis ? data.createdAt.toMillis() : now,
          expiresAtMs,
        };
        activeDocs.push(item);

        // Se este dispositivo é o remetente e o outro dispositivo respondeu com answerSdp
        if (item.senderDeviceId === DEVICE_ID && item.answerSdp) {
          const sender = state.personalP2pSenders.get(item.id);
          if (sender && !sender.answerAccepted) {
            sender.answerAccepted = true;
            sender.statusText = 'Conectando ao seu outro dispositivo...';
            sender.session.acceptAnswer(item.answerSdp).catch((err) => {
              console.error('Erro ao aceitar answerSdp pessoal:', err);
              sender.statusText = 'Falha ao conectar via P2P.';
              renderPersonalP2pList();
            });
          }
        }
      }

      state.personalP2pDocs = activeDocs;
      renderPersonalP2pList();
    },
    (err) => {
      console.error('Erro no onSnapshot de /users/{uid}/p2p:', err);
    }
  );
}

async function sendPersonalP2pFile(file) {
  if (!state.user || !file) return;
  if (IS_DEMO_MODE) {
    showToast('Envio P2P real requer conexão com o Firebase.', 'error');
    return;
  }

  const sessionId = `p2p-${Date.now()}-${generateSixDigitCode()}`;
  const expiresAtMs = Date.now() + 10 * 60 * 1000;
  const docRef = doc(db, 'users', state.user.uid, 'p2p', sessionId);

  els.personalSendBtn.disabled = true;
  els.personalSendLabel.textContent = 'Preparando P2P...';

  try {
    const senderState = {
      session: null,
      answerAccepted: false,
      progressPct: 0,
      sending: false,
      statusText: 'Aguardando você clicar em Receber no outro aparelho...',
    };

    const session = await createP2pSender(file, {
      onOpen: () => {
        senderState.sending = true;
        senderState.statusText = 'Conectado! Enviando sem compressão...';
        renderPersonalP2pList();
      },
      onProgress: ({ percent, bytesPerSec }) => {
        senderState.sending = true;
        senderState.progressPct = percent;
        senderState.statusText = `Enviando (${formatFileSize(bytesPerSec)}/s)...`;
        renderPersonalP2pList();
      },
      onComplete: async () => {
        senderState.progressPct = 100;
        senderState.statusText = 'Enviado na qualidade original!';
        renderPersonalP2pList();
        showToast('Arquivo entregue ao seu outro dispositivo!', 'success');
        try {
          await deleteDoc(docRef);
        } catch {}
        state.personalP2pSenders.delete(sessionId);
      },
      onError: (err) => {
        console.error('Erro P2P pessoal remetente:', err);
        senderState.statusText = err.message || 'Conexão P2P encerrada.';
        renderPersonalP2pList();
        showToast(err.message || 'Falha no envio P2P.', 'error');
      },
    });

    senderState.session = session;
    state.personalP2pSenders.set(sessionId, senderState);

    await setDoc(docRef, {
      offerSdp: session.offerSdp,
      fileName: file.name.slice(0, 240),
      fileSize: file.size,
      fileType: (file.type || 'application/octet-stream').slice(0, 120),
      senderDeviceId: DEVICE_ID,
      createdAt: serverTimestamp(),
      expiresAt: Timestamp.fromMillis(expiresAtMs),
    });

    setSelectedPersonalFile(null);
    showToast('Arquivo pronto! Abra no seu outro aparelho e clique em Receber.', 'success');
  } catch (err) {
    console.error('Erro ao iniciar P2P pessoal:', err);
    state.personalP2pSenders.delete(sessionId);
    showToast('Erro ao preparar envio P2P.', 'error');
  } finally {
    els.personalSendBtn.disabled = false;
    els.personalSendLabel.textContent = state.selectedPersonalFile
      ? 'Enviar Arquivo (P2P)'
      : 'Enviar';
  }
}

async function receivePersonalP2pFile(p2pDoc) {
  if (!state.user || !p2pDoc) return;

  const existing = state.personalP2pReceivers.get(p2pDoc.id);
  if (existing?.blobUrl) {
    triggerBlobDownload(existing.blobUrl, existing.fileName);
    return;
  }

  const rxState = {
    session: null,
    blobUrl: null,
    fileName: p2pDoc.fileName,
    progressPct: 0,
    receiving: true,
    done: false,
    statusText: 'Conectando ao seu outro aparelho...',
  };
  state.personalP2pReceivers.set(p2pDoc.id, rxState);
  renderPersonalP2pList();

  try {
    const docRef = doc(db, 'users', state.user.uid, 'p2p', p2pDoc.id);
    const session = await createP2pReceiver(p2pDoc.offerSdp, p2pDoc, {
      onProgress: ({ percent, bytesPerSec }) => {
        rxState.progressPct = percent;
        rxState.statusText = `Recebendo direto (${formatFileSize(bytesPerSec)}/s)...`;
        renderPersonalP2pList();
      },
      onComplete: (blob) => {
        rxState.blobUrl = URL.createObjectURL(blob);
        rxState.progressPct = 100;
        rxState.receiving = false;
        rxState.done = true;
        rxState.statusText = 'Recebido na qualidade 100% original!';
        renderPersonalP2pList();
        triggerBlobDownload(rxState.blobUrl, rxState.fileName);
        showToast(`Arquivo "${rxState.fileName}" baixado!`, 'success');
      },
      onError: (err) => {
        console.error('Erro P2P pessoal receptor:', err);
        rxState.receiving = false;
        rxState.statusText = err.message || 'Falha na conexão P2P.';
        renderPersonalP2pList();
        showToast(err.message || 'Não foi possível receber via P2P.', 'error');
      },
    });

    rxState.session = session;
    await updateDoc(docRef, { answerSdp: session.answerSdp });
    rxState.statusText = 'Aguardando início da transferência...';
    renderPersonalP2pList();
  } catch (err) {
    console.error('Erro ao conectar P2P pessoal:', err);
    rxState.receiving = false;
    rxState.statusText = 'Não foi possível conectar via P2P.';
    renderPersonalP2pList();
    showToast('Erro ao receber arquivo P2P.', 'error');
  }
}

async function cancelPersonalP2p(sessionId) {
  const sender = state.personalP2pSenders.get(sessionId);
  if (sender) {
    try { sender.session?.close(); } catch {}
    state.personalP2pSenders.delete(sessionId);
  }
  const rx = state.personalP2pReceivers.get(sessionId);
  if (rx) {
    try { rx.session?.close(); } catch {}
    if (rx.blobUrl) {
      try { URL.revokeObjectURL(rx.blobUrl); } catch {}
    }
    state.personalP2pReceivers.delete(sessionId);
  }

  if (state.user && !IS_DEMO_MODE) {
    try {
      await deleteDoc(doc(db, 'users', state.user.uid, 'p2p', sessionId));
    } catch {}
  }
  showToast('Transferência P2P removida.');
}

function triggerBlobDownload(blobUrl, fileName) {
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = fileName || 'arquivo';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function renderPersonalP2pList() {
  const docs = state.personalP2pDocs || [];
  els.personalP2pList.innerHTML = '';
  els.personalP2pList.classList.toggle('hidden', docs.length === 0);

  if (docs.length === 0) return;

  const fragment = document.createDocumentFragment();

  for (const p2pDoc of docs) {
    const isMine = p2pDoc.senderDeviceId === DEVICE_ID;
    const sender = state.personalP2pSenders.get(p2pDoc.id);
    const receiver = state.personalP2pReceivers.get(p2pDoc.id);

    const card = document.createElement('article');
    card.className = 'item-card personal-p2p-card';

    const meta = document.createElement('div');
    meta.className = 'item-meta';

    const badge = document.createElement('span');
    badge.className = 'tag tag-accent';
    badge.textContent = isMine ? 'ARQUIVO P2P • ENVIANDO' : 'ARQUIVO P2P • DISPONÍVEL';

    const quality = document.createElement('span');
    quality.className = 'p2p-quality-badge';
    quality.textContent = '100% original';

    meta.append(badge, quality);

    const preview = document.createElement('div');
    preview.className = 'file-preview-card';
    const icon = document.createElement('span');
    icon.className = 'file-preview-icon';
    icon.textContent = getFileEmoji(p2pDoc.fileType, p2pDoc.fileName);

    const info = document.createElement('div');
    info.className = 'file-preview-info';
    const nameEl = document.createElement('strong');
    nameEl.className = 'file-preview-name';
    nameEl.textContent = p2pDoc.fileName;
    const subEl = document.createElement('span');
    subEl.className = 'file-preview-meta';
    subEl.textContent = `${formatFileSize(p2pDoc.fileSize)} • Sem compressão`;
    info.append(nameEl, subEl);
    preview.append(icon, info);

    card.append(meta, preview);

    // Barra de progresso se estiver transferindo
    const progressPct = isMine ? sender?.progressPct : receiver?.progressPct;
    const statusText = isMine ? sender?.statusText : receiver?.statusText;
    const showProgress = Boolean((isMine && sender?.sending) || (!isMine && receiver));

    if (showProgress) {
      const wrap = document.createElement('div');
      wrap.className = 'p2p-progress-wrap';
      wrap.style.marginTop = '2px';

      const hdr = document.createElement('div');
      hdr.className = 'p2p-progress-header';
      const lbl = document.createElement('span');
      lbl.className = 'p2p-progress-label';
      lbl.textContent = statusText || 'Transferindo...';
      const pct = document.createElement('span');
      pct.className = 'mono p2p-progress-pct';
      pct.textContent = `${progressPct || 0}%`;
      hdr.append(lbl, pct);

      const track = document.createElement('div');
      track.className = 'p2p-progress-track';
      const bar = document.createElement('div');
      bar.className = 'p2p-progress-bar';
      bar.style.width = `${progressPct || 0}%`;
      track.appendChild(bar);

      wrap.append(hdr, track);
      card.appendChild(wrap);
    }

    const actions = document.createElement('div');
    actions.className = 'item-actions';

    if (isMine) {
      const hint = document.createElement('span');
      hint.className = 'muted-text';
      hint.style.fontSize = '0.75rem';
      hint.textContent = sender?.statusText || 'Abra no seu outro aparelho e clique em Receber';

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'item-action-btn';
      cancelBtn.style.marginLeft = 'auto';
      cancelBtn.textContent = 'Cancelar';
      cancelBtn.addEventListener('click', () => cancelPersonalP2p(p2pDoc.id));

      actions.append(hint, cancelBtn);
    } else {
      const rxBtn = document.createElement('button');
      rxBtn.type = 'button';
      rxBtn.className = 'btn btn-primary btn-sm';
      rxBtn.style.flex = '1';
      rxBtn.disabled = Boolean(receiver?.receiving);
      rxBtn.textContent = receiver?.done
        ? '✓ Salvo (Baixar novamente)'
        : receiver?.receiving
          ? 'Recebendo...'
          : '⬇ Receber e Baixar Agora';
      rxBtn.addEventListener('click', () => receivePersonalP2pFile(p2pDoc));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'item-action-btn delete-btn';
      delBtn.title = 'Descartar';
      delBtn.setAttribute('aria-label', 'Descartar transferência');
      delBtn.textContent = '×';
      delBtn.addEventListener('click', () => cancelPersonalP2p(p2pDoc.id));

      actions.append(rxBtn, delBtn);
    }

    card.appendChild(actions);
    fragment.appendChild(card);
  }

  els.personalP2pList.appendChild(fragment);
}

// ============================================================================
// ENTREGA SEGURA — /drops/{code6Digits} e /p2p/{code6Digits}
// ============================================================================
function cleanupP2pSender() {
  if (!state.p2pSender) return;
  try { state.p2pSender.unsubscribe?.(); } catch {}
  try { state.p2pSender.session?.close(); } catch {}
  state.p2pSender = null;
}

function cleanupP2pReceiver() {
  if (!state.p2pReceiver) return;
  try { state.p2pReceiver.session?.close(); } catch {}
  if (state.p2pReceiver.blobUrl) {
    try { URL.revokeObjectURL(state.p2pReceiver.blobUrl); } catch {}
  }
  state.p2pReceiver = null;
}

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

  cleanupP2pSender();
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
    setActiveDrop({ code, content: trimmed, type, expiresAtMs, burnAfterReading, isP2p: false });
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

    setActiveDrop({ code, content: trimmed, type, expiresAtMs, burnAfterReading, isP2p: false });
    showToast(`Código ${formatCodeDisplay(code)} gerado!`, 'success');
  } catch (err) {
    console.error('Erro ao criar Entrega Segura:', err);
    showToast('Erro ao criar Entrega Segura. Verifique as regras do Firestore.', 'error');
  }
}

async function createP2pTransfer(file) {
  if (!state.user) {
    openModal('authModal');
    showToast('Faça login para enviar arquivos via P2P.', 'accent');
    return;
  }
  if (!file) return;

  if (IS_DEMO_MODE) {
    showToast('Envio P2P real requer conexão com o Firebase.', 'error');
    return;
  }

  cleanupP2pSender();
  const code = generateSixDigitCode();
  const expiresAtMs = Date.now() + 10 * 60 * 1000; // 10 min para conectar

  els.createDropSubmitBtn.disabled = true;
  els.createDropSubmitLabel.textContent = 'Preparando conexão P2P...';

  try {
    const p2pRef = doc(db, 'p2p', code);

    const session = await createP2pSender(file, {
      onOpen: () => {
        els.activeDropStatusLabel.textContent = 'Conectado via WebRTC';
        els.activeDropProgressWrap.classList.remove('hidden');
        els.activeDropProgressLabel.textContent = 'Enviando na qualidade original...';
      },
      onProgress: ({ percent, bytesPerSec }) => {
        els.activeDropProgressWrap.classList.remove('hidden');
        els.activeDropProgressBar.style.width = `${percent}%`;
        els.activeDropProgressPct.textContent = `${percent}%`;
        els.activeDropProgressLabel.textContent = `Enviando sem compressão (${formatFileSize(bytesPerSec)}/s)...`;
      },
      onComplete: async () => {
        els.activeDropStatusLabel.textContent = 'Transferência concluída!';
        els.activeDropProgressBar.style.width = '100%';
        els.activeDropProgressPct.textContent = '100%';
        els.activeDropProgressLabel.textContent = 'Arquivo entregue • Sinalização removida';
        showToast('Arquivo enviado na qualidade original!', 'success');
        try {
          await deleteDoc(p2pRef);
        } catch {}
      },
      onError: (err) => {
        console.error('Erro P2P remetente:', err);
        els.activeDropStatusLabel.textContent = 'Conexão P2P encerrada';
        showToast(err.message || 'Falha na transferência P2P.', 'error');
      },
    });

    await setDoc(p2pRef, {
      offerSdp: session.offerSdp,
      fileName: file.name.slice(0, 240),
      fileSize: file.size,
      fileType: (file.type || 'application/octet-stream').slice(0, 120),
      ownerUid: state.user.uid,
      createdAt: serverTimestamp(),
      expiresAt: Timestamp.fromMillis(expiresAtMs),
    });

    const unsubscribe = onSnapshot(p2pRef, (snap) => {
      if (!snap.exists()) return;
      const data = snap.data();
      if (data.answerSdp) {
        els.activeDropStatusLabel.textContent = 'Dispositivo conectado...';
        session.acceptAnswer(data.answerSdp).catch((err) => {
          console.error('Erro ao aceitar answerSdp:', err);
          showToast('Não foi possível concluir a conexão P2P.', 'error');
        });
      }
    });

    state.p2pSender = { session, unsubscribe, code };

    setActiveDrop({
      code,
      type: 'ARQUIVO P2P',
      expiresAtMs,
      burnAfterReading: false,
      isP2p: true,
      fileName: file.name,
      fileSize: file.size,
    });
    setSelectedP2pFile(null);
    showToast(`Código P2P ${formatCodeDisplay(code)} pronto!`, 'success');
  } catch (err) {
    console.error('Erro ao iniciar P2P:', err);
    cleanupP2pSender();
    showToast('Erro ao gerar código P2P. Tente novamente.', 'error');
  } finally {
    els.createDropSubmitBtn.disabled = !state.user;
    els.createDropSubmitLabel.textContent = state.selectedP2pFile
      ? 'Gerar Código P2P (6 dígitos)'
      : 'Gerar Código Seguro';
  }
}

async function receiveP2pFile(cleanCode, p2pRef, data) {
  cleanupP2pReceiver();

  if (data.answerSdp) {
    showToast('Este código P2P já foi conectado por outro dispositivo.', 'error');
    return;
  }

  // Oculta formulário de código e exibe cartão do arquivo
  els.receiveCodeForm.classList.add('hidden');
  els.receivedResultBox.classList.add('hidden');
  els.receivedFileBox.classList.remove('hidden');

  els.rxFileIcon.textContent = getFileEmoji(data.fileType, data.fileName);
  els.rxFileName.textContent = data.fileName || 'arquivo';
  els.rxFileMeta.textContent = `${formatFileSize(data.fileSize)} • Sem compressão`;
  els.rxFileStatus.textContent = 'Estabelecendo conexão direta P2P...';
  els.rxFilePct.textContent = '0%';
  els.rxFileBar.style.width = '0%';
  els.rxDownloadBtn.disabled = true;
  els.rxDownloadBtn.textContent = 'Recebendo...';

  try {
    const session = await createP2pReceiver(data.offerSdp, data, {
      onProgress: ({ percent, bytesPerSec }) => {
        els.rxFileBar.style.width = `${percent}%`;
        els.rxFilePct.textContent = `${percent}%`;
        els.rxFileStatus.textContent = `Recebendo direto (${formatFileSize(bytesPerSec)}/s)...`;
      },
      onComplete: (blob) => {
        const blobUrl = URL.createObjectURL(blob);
        if (state.p2pReceiver) {
          state.p2pReceiver.blobUrl = blobUrl;
        }
        els.rxFileBar.style.width = '100%';
        els.rxFilePct.textContent = '100%';
        els.rxFileStatus.textContent = 'Pronto para salvar na qualidade original!';
        els.rxDownloadBtn.disabled = false;
        els.rxDownloadBtn.textContent = `⬇ Baixar ${data.fileName || 'Arquivo'}`;
        showToast('Arquivo recebido na qualidade original!', 'success');
      },
      onError: (err) => {
        console.error('Erro P2P receptor:', err);
        els.rxFileStatus.textContent = err.message || 'Falha na conexão direta P2P.';
        showToast(err.message || 'Não foi possível conectar via P2P.', 'error');
      },
    });

    state.p2pReceiver = {
      session,
      blobUrl: null,
      fileName: data.fileName || 'arquivo',
    };

    await updateDoc(p2pRef, { answerSdp: session.answerSdp });
    els.rxFileStatus.textContent = 'Conectando ao remetente...';
  } catch (err) {
    console.error('Erro ao conectar P2P:', err);
    resetReceiveUI();
    showToast('Não foi possível conectar à transferência P2P.', 'error');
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
      // 1. Tenta buscar texto/link em /drops/{code}
      let snap = null;
      const dropRef = doc(db, 'drops', cleanCode);
      try {
        const candidateSnap = await getDoc(dropRef);
        if (candidateSnap.exists()) snap = candidateSnap;
      } catch (dropErr) {
        if (dropErr.code !== 'permission-denied') throw dropErr;
      }

      if (snap) {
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
      } else {
        // 2. Se não houver texto, tenta sinalização de arquivo P2P em /p2p/{code}
        const p2pRef = doc(db, 'p2p', cleanCode);
        let p2pSnap = null;
        try {
          const candidateP2p = await getDoc(p2pRef);
          if (candidateP2p.exists()) p2pSnap = candidateP2p;
        } catch (p2pErr) {
          if (p2pErr.code !== 'permission-denied') throw p2pErr;
        }

        if (!p2pSnap) {
          showToast('Código não encontrado ou expirado.', 'error');
          return;
        }

        const p2pData = p2pSnap.data();
        const expiresAtMs = p2pData.expiresAt?.toMillis ? p2pData.expiresAt.toMillis() : 0;
        if (expiresAtMs && Date.now() >= expiresAtMs) {
          showToast('Este código P2P já expirou.', 'error');
          return;
        }

        await receiveP2pFile(cleanCode, p2pRef, p2pData);
        return;
      }
    }

    renderReceivedDrop(dropData);
    showToast('Entrega Segura aberta com sucesso!', 'success');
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
  const { code, isP2p } = state.activeDrop;

  if (isP2p) {
    cleanupP2pSender();
  }

  if (IS_DEMO_MODE) {
    const drops = demoStore.getDrops();
    delete drops[code];
    demoStore.saveDrops(drops);
    clearActiveDropUI();
    showToast('Entrega revogada e destruída.');
    return;
  }

  try {
    await deleteDoc(doc(db, isP2p ? 'p2p' : 'drops', code));
    clearActiveDropUI();
    showToast(isP2p ? 'Transferência P2P encerrada.' : 'Entrega revogada e destruída.');
  } catch (err) {
    console.error('Erro ao revogar entrega:', err);
    clearActiveDropUI();
    showToast('Entrega encerrada.');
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
  els.createDropSection.classList.toggle('hidden', !isAuthed);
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

function setSelectedP2pFile(file) {
  state.selectedP2pFile = file || null;
  const hasFile = Boolean(file);

  els.dropTextGroup.classList.toggle('hidden', hasFile);
  els.p2pSelectedGroup.classList.toggle('hidden', !hasFile);
  els.createDropSubmitLabel.textContent = hasFile
    ? 'Gerar Código P2P (6 dígitos)'
    : 'Gerar Código Seguro';

  if (file) {
    els.p2pSelectedFileIcon.textContent = getFileEmoji(file.type, file.name);
    els.p2pSelectedFileName.textContent = file.name;
    els.p2pSelectedFileMeta.textContent = `${formatFileSize(file.size)} • Original sem compressão`;
    els.dropByteCounter.textContent = 'P2P • Original';
    els.dropByteCounter.classList.remove('over-limit');
  } else {
    els.p2pFileInput.value = '';
    updateByteCounter(els.dropContentInput, els.dropByteCounter);
  }
}

function setActiveDrop(drop) {
  state.activeDrop = drop;
  const isP2p = Boolean(drop.isP2p);

  els.activeDropStatusLabel.textContent = isP2p ? 'P2P Pronto • Aguardando' : 'Entrega Ativa';
  els.activeDropCodeLabel.textContent = isP2p
    ? 'Código de transferência direta'
    : 'Código de acesso único';
  els.activeDropCode.textContent = formatCodeDisplay(drop.code);
  els.activeDropHint.textContent = isP2p
    ? `${drop.fileName} • ${formatFileSize(drop.fileSize)} • Sem compressão`
    : 'Toque para copiar o código';

  els.activeDropProgressWrap.classList.add('hidden');
  els.activeDropProgressBar.style.width = '0%';
  els.activeDropProgressPct.textContent = '0%';

  els.activeDropTypeBadge.textContent = drop.type || 'TEXTO';
  els.activeDropBurnBadge.classList.toggle('hidden', isP2p || !drop.burnAfterReading);
  els.revokeActiveDropBtn.textContent = isP2p
    ? 'Encerrar transferência P2P'
    : 'Revogar e destruir agora';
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
  cleanupP2pSender();
  state.activeDrop = null;
  if (state.countdownTimer) {
    clearInterval(state.countdownTimer);
    state.countdownTimer = null;
  }
  els.activeDropCard.classList.add('hidden');
}

function resetReceiveUI() {
  cleanupP2pReceiver();
  els.receivedResultBox.classList.add('hidden');
  els.receivedFileBox.classList.add('hidden');
  els.receivedContentText.textContent = '';
  els.receiveCodeInput.value = '';
  els.receiveCodeForm.classList.remove('hidden');
  els.receiveCodeInput.focus();
}

function renderReceivedDrop(dropData) {
  const type = dropData.type || 'TEXTO';
  els.receivedTypeTag.textContent = type;
  els.receivedTypeTag.className = `tag tag-${type.toLowerCase()}`;

  els.receivedContentText.textContent = dropData.content;
  els.receivedContentText.classList.toggle('is-code', looksLikeCode(dropData.content));

  const linkValid = isUrl(dropData.content);
  els.openReceivedLinkBtn.classList.toggle('hidden', !linkValid);
  if (linkValid) {
    els.openReceivedLinkBtn.href = dropData.content.trim();
  }

  // Oculta o formulário de código para deixar apenas o conteúdo recebido em foco
  els.receiveCodeForm.classList.add('hidden');
  els.receivedFileBox.classList.add('hidden');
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
  els.gateGoToReceiveBtn.addEventListener('click', () => {
    setMode('safedrop');
    els.receiveCodeInput.focus();
  });

  els.googleSignInBtn.addEventListener('click', signInWithGoogleHandler);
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

  // Modo Pessoal: anexar arquivo (botão ou arrastar/soltar no compositor)
  els.personalAttachBtn.addEventListener('click', () => els.personalFileInput.click());
  els.personalFileInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) setSelectedPersonalFile(file);
  });
  els.personalClearFileBtn.addEventListener('click', () => {
    setSelectedPersonalFile(null);
  });
  els.personalComposerForm.addEventListener('dragover', (e) => {
    e.preventDefault();
    els.personalComposerForm.classList.add('drag-over');
  });
  els.personalComposerForm.addEventListener('dragleave', () => {
    els.personalComposerForm.classList.remove('drag-over');
  });
  els.personalComposerForm.addEventListener('drop', (e) => {
    e.preventDefault();
    els.personalComposerForm.classList.remove('drag-over');
    const file = e.dataTransfer?.files?.[0];
    if (file) setSelectedPersonalFile(file);
  });

  // Modo Pessoal: enviar item (texto ou arquivo P2P)
  els.personalComposerForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.selectedPersonalFile) {
      await sendPersonalP2pFile(state.selectedPersonalFile);
      return;
    }

    const content = els.personalInput.value;
    if (!content.trim()) {
      showToast('Cole um texto/link ou anexe um arquivo primeiro.', 'error');
      els.personalInput.focus();
      return;
    }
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

  // Entrega Segura (Texto): contador de bytes & criar código
  els.dropContentInput.addEventListener('input', () => {
    updateByteCounter(els.dropContentInput, els.dropByteCounter);
  });

  els.createDropForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.selectedP2pFile) {
      await createP2pTransfer(state.selectedP2pFile);
      return;
    }

    const content = els.dropContentInput.value;
    if (!content.trim()) {
      showToast('Cole um texto/link ou anexe um arquivo primeiro.', 'error');
      els.dropContentInput.focus();
      return;
    }
    els.createDropSubmitBtn.disabled = true;
    await createSafeDrop(content, state.selectedTtlMinutes, els.burnAfterReadingToggle.checked);
    els.createDropSubmitBtn.disabled = !state.user;
    if (state.activeDrop) {
      els.dropContentInput.value = '';
      updateByteCounter(els.dropContentInput, els.dropByteCounter);
    }
  });

  // Anexar arquivo (botão ou arrastar/soltar em qualquer ponto do cartão)
  els.p2pAttachBtn.addEventListener('click', () => els.p2pFileInput.click());

  els.createDropSection.addEventListener('dragover', (e) => {
    e.preventDefault();
    els.createDropSection.classList.add('drag-over');
  });
  els.createDropSection.addEventListener('dragleave', () => {
    els.createDropSection.classList.remove('drag-over');
  });
  els.createDropSection.addEventListener('drop', (e) => {
    e.preventDefault();
    els.createDropSection.classList.remove('drag-over');
    const file = e.dataTransfer?.files?.[0];
    if (file) setSelectedP2pFile(file);
  });

  els.p2pFileInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) setSelectedP2pFile(file);
  });

  els.p2pClearFileBtn.addEventListener('click', () => {
    setSelectedP2pFile(null);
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

  els.rxDownloadBtn.addEventListener('click', () => {
    if (!state.p2pReceiver?.blobUrl) return;
    const a = document.createElement('a');
    a.href = state.p2pReceiver.blobUrl;
    a.download = state.p2pReceiver.fileName || 'arquivo';
    document.body.appendChild(a);
    a.click();
    a.remove();
  });

  els.clearReceivedBtn.addEventListener('click', resetReceiveUI);
  els.clearReceivedFileBtn.addEventListener('click', resetReceiveUI);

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
    getRedirectResult(auth).catch((err) => {
      console.error('Erro no retorno do login Google:', err);
      showToast(mapAuthError(err.code), 'error');
    });
    onAuthStateChanged(auth, (user) => handleAuthChange(user));
  }

  checkUrlCodeParam();
}

init();
