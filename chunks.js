/**
 * PassaFácil — Transferência Temporária em Blocos (Firestore Spark)
 * Divide PDFs e imagens (até 15 MB) em blocos de 512 KB (qualidade 100% original,
 * sem compressão), funciona em qualquer rede/4G e com o celular fechado, e apaga
 * todos os blocos automaticamente após o download.
 */

import {
  FILE_CHUNK_BYTES,
  MAX_FILE_BYTES,
  uint8ToBase64,
  base64ToUint8,
} from './utils.js';

/**
 * Envia um arquivo em blocos de 512 KB para uma subcoleção `chunks` no Firestore.
 */
export async function uploadFileInChunks(file, writeChunkFn, onProgress, onChunkWritten) {
  if (!file) throw new Error('Nenhum arquivo selecionado.');
  if (file.size <= 0) throw new Error('O arquivo está vazio.');
  if (file.size > MAX_FILE_BYTES) {
    throw new Error('Arquivo excede o limite de 15 MB.');
  }

  const chunkCount = Math.ceil(file.size / FILE_CHUNK_BYTES);

  // Envia em pequenos lotes paralelos (3 por vez) fatiando sob demanda para economizar RAM
  const CONCURRENCY = 3;
  let completed = 0;

  for (let start = 0; start < chunkCount; start += CONCURRENCY) {
    const batch = [];
    for (let idx = start; idx < Math.min(start + CONCURRENCY, chunkCount); idx++) {
      const byteStart = idx * FILE_CHUNK_BYTES;
      const byteEnd = Math.min(file.size, byteStart + FILE_CHUNK_BYTES);
      batch.push(
        file
          .slice(byteStart, byteEnd)
          .arrayBuffer()
          .then((buf) => {
            const data = uint8ToBase64(new Uint8Array(buf));
            return writeChunkFn(idx, data);
          })
          .then(() => {
            onChunkWritten?.(idx);
            completed += 1;
            onProgress?.({
              completed,
              total: chunkCount,
              percent: Math.round((completed / chunkCount) * 100),
            });
          })
      );
    }
    await Promise.all(batch);
  }

  return { chunkCount };
}

/**
 * Baixa todos os blocos (0..chunkCount-1) e remonta o Blob 100% original.
 */
export async function downloadFileFromChunks(chunkCount, fileType, readChunkFn, onProgress) {
  const parts = new Array(chunkCount);
  const CONCURRENCY = 4;
  let completed = 0;

  for (let start = 0; start < chunkCount; start += CONCURRENCY) {
    const batch = [];
    for (let idx = start; idx < Math.min(start + CONCURRENCY, chunkCount); idx++) {
      batch.push(
        readChunkFn(idx).then((base64) => {
          if (typeof base64 !== 'string' || !base64) {
            throw new Error(`Bloco ${idx} ausente ou expirado.`);
          }
          parts[idx] = base64ToUint8(base64);
          completed += 1;
          onProgress?.({
            completed,
            total: chunkCount,
            percent: Math.round((completed / chunkCount) * 100),
          });
        })
      );
    }
    await Promise.all(batch);
  }

  return new Blob(parts, { type: fileType || 'application/octet-stream' });
}

/**
 * Apaga todos os blocos (0..chunkCount-1) em lotes paralelos.
 */
export async function deleteFileChunks(chunkCount, deleteChunkFn) {
  const CONCURRENCY = 6;
  for (let start = 0; start < chunkCount; start += CONCURRENCY) {
    const batch = [];
    for (let idx = start; idx < Math.min(start + CONCURRENCY, chunkCount); idx++) {
      batch.push(deleteChunkFn(idx).catch(() => {}));
    }
    await Promise.all(batch);
  }
}
