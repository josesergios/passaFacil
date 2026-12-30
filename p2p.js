/**
 * PassaFácil — Transferência Direta P2P (WebRTC DataChannel)
 * Envio de arquivos na qualidade 100% original (sem compressão e sem storage).
 */

import { P2P_CHUNK_SIZE } from './utils.js';

const ICE_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ],
};

/**
 * Aguarda coleta dos candidatos ICE (Vanilla ICE) com timeout seguro
 * para manter a sinalização em apenas 1 documento no Firestore.
 */
function waitForIceGathering(pc, timeoutMs = 4000) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pc.removeEventListener('icegatheringstatechange', onState);
      resolve();
    }, timeoutMs);

    const onState = () => {
      if (pc.iceGatheringState === 'complete') {
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onState);
        resolve();
      }
    };
    pc.addEventListener('icegatheringstatechange', onState);
  });
}

/**
 * Cria sessão remetente (Offer + DataChannel com controle de backpressure).
 */
export async function createP2pSender(file, { onOpen, onProgress, onComplete, onError }) {
  const pc = new RTCPeerConnection(ICE_CONFIG);
  const channel = pc.createDataChannel('passafacil-file', { ordered: true });
  channel.binaryType = 'arraybuffer';

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try { channel.close(); } catch {}
    try { pc.close(); } catch {}
  };

  pc.addEventListener('connectionstatechange', () => {
    if (pc.connectionState === 'failed') {
      if (!closed) {
        onError?.(new Error('Conexão P2P falhou (rede restritiva ou firewall bloqueando P2P).'));
        close();
      }
    }
  });

  channel.addEventListener('open', async () => {
    try {
      onOpen?.();
      const buffer = await file.arrayBuffer();
      const total = buffer.byteLength;
      let offset = 0;
      const startedAt = performance.now();

      channel.bufferedAmountLowThreshold = P2P_CHUNK_SIZE * 4;

      const sendNext = () => {
        if (closed || channel.readyState !== 'open') return;

        while (offset < total) {
          if (channel.bufferedAmount > P2P_CHUNK_SIZE * 16) {
            channel.addEventListener('bufferedamountlow', sendNext, { once: true });
            return;
          }
          const end = Math.min(offset + P2P_CHUNK_SIZE, total);
          channel.send(buffer.slice(offset, end));
          offset = end;

          const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
          onProgress?.({
            loaded: offset,
            total,
            percent: Math.round((offset / total) * 100),
            bytesPerSec: offset / elapsedSec,
          });
        }

        // Sinaliza fim da transmissão sem alterar bytes do arquivo
        channel.send(JSON.stringify({ __pfDone: true, total }));
        onComplete?.();
      };

      sendNext();
    } catch (err) {
      onError?.(err);
      close();
    }
  });

  channel.addEventListener('error', (err) => {
    if (!closed) onError?.(err);
  });

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitForIceGathering(pc);

  return {
    offerSdp: pc.localDescription.sdp,
    async acceptAnswer(answerSdp) {
      if (closed || pc.currentRemoteDescription) return;
      await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    },
    close,
  };
}

/**
 * Cria sessão receptora (Answer + montagem fiel do Blob original).
 */
export async function createP2pReceiver(
  offerSdp,
  fileMeta,
  { onProgress, onComplete, onError }
) {
  const pc = new RTCPeerConnection(ICE_CONFIG);
  const chunks = [];
  let receivedBytes = 0;
  let completed = false;
  let closed = false;
  const startedAt = performance.now();

  const close = () => {
    if (closed) return;
    closed = true;
    try { pc.close(); } catch {}
  };

  pc.addEventListener('connectionstatechange', () => {
    if (pc.connectionState === 'failed') {
      if (!completed && !closed) {
        onError?.(new Error('Não foi possível estabelecer conexão direta P2P nesta rede (firewall/NAT restritivo).'));
        close();
      }
    }
  });

  pc.addEventListener('datachannel', (event) => {
    const channel = event.channel;
    channel.binaryType = 'arraybuffer';

    channel.addEventListener('message', (msg) => {
      if (typeof msg.data === 'string') {
        try {
          const parsed = JSON.parse(msg.data);
          if (parsed && parsed.__pfDone) {
            completed = true;
            const blob = new Blob(chunks, {
              type: fileMeta.fileType || 'application/octet-stream',
            });
            onComplete?.(blob);
            setTimeout(close, 300);
          }
        } catch {
          // Ignora mensagens de texto desconhecidas
        }
        return;
      }

      const chunk = msg.data;
      chunks.push(chunk);
      receivedBytes += chunk.byteLength;

      const total = Math.max(1, Number(fileMeta.fileSize) || receivedBytes);
      const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
      onProgress?.({
        loaded: receivedBytes,
        total,
        percent: Math.min(100, Math.round((receivedBytes / total) * 100)),
        bytesPerSec: receivedBytes / elapsedSec,
      });
    });

    channel.addEventListener('error', (err) => {
      if (!completed && !closed) onError?.(err);
    });
  });

  await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await waitForIceGathering(pc);

  return {
    answerSdp: pc.localDescription.sdp,
    close,
  };
}
