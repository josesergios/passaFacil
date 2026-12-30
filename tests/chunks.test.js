import test from 'node:test';
import assert from 'node:assert/strict';
import {
  uploadFileInChunks,
  downloadFileFromChunks,
  deleteFileChunks,
} from '../chunks.js';
import { FILE_CHUNK_BYTES, MAX_FILE_BYTES } from '../utils.js';

/**
 * Helper leve compatível com a interface File/Blob usada em chunks.js
 */
function makeMockFile(bytes, type = 'application/pdf') {
  const blob = new Blob([bytes], { type });
  return blob;
}

test('uploadFileInChunks e downloadFileFromChunks preservam integridade binária 100% em múltiplos blocos', async () => {
  // 1.2 MB (~3 blocos de 512 KB) com padrão binário completo (0..255)
  const totalBytes = FILE_CHUNK_BYTES * 2 + 123456;
  const original = new Uint8Array(totalBytes);
  for (let i = 0; i < totalBytes; i++) {
    original[i] = (i * 31 + 17) & 0xff;
  }

  const file = makeMockFile(original, 'application/pdf');
  const store = new Map();
  const writtenIndexes = [];
  const uploadProgress = [];

  const { chunkCount } = await uploadFileInChunks(
    file,
    async (idx, data) => {
      store.set(idx, data);
    },
    (p) => uploadProgress.push(p.percent),
    (idx) => writtenIndexes.push(idx)
  );

  assert.equal(chunkCount, 3);
  assert.equal(store.size, 3);
  assert.deepEqual([...writtenIndexes].sort((a, b) => a - b), [0, 1, 2]);
  assert.equal(uploadProgress.at(-1), 100);

  const downloadProgress = [];
  const blob = await downloadFileFromChunks(
    chunkCount,
    'application/pdf',
    async (idx) => store.get(idx) ?? null,
    (p) => downloadProgress.push(p.percent)
  );

  assert.equal(blob.type, 'application/pdf');
  assert.equal(downloadProgress.at(-1), 100);

  const reconstructed = new Uint8Array(await blob.arrayBuffer());
  assert.equal(reconstructed.length, original.length);
  assert.deepEqual(reconstructed, original);
});

test('uploadFileInChunks trata fronteiras exatas de 512 KB, 512 KB + 1 B, vazio e > 15 MB', async () => {
  await assert.rejects(() => uploadFileInChunks(null, async () => {}), /Nenhum arquivo/);
  await assert.rejects(() => uploadFileInChunks(makeMockFile(new Uint8Array(0)), async () => {}), /vazio/);

  let calledOverLimit = false;
  await assert.rejects(
    () =>
      uploadFileInChunks(
        { size: MAX_FILE_BYTES + 1, slice: () => new Blob([]) },
        async () => {
          calledOverLimit = true;
        }
      ),
    /15 MB/
  );
  assert.equal(calledOverLimit, false, 'Não deve enviar blocos quando excede 15 MB');

  // Exatamente 512 KB -> 1 bloco
  const exactStore = new Map();
  const resExact = await uploadFileInChunks(
    makeMockFile(new Uint8Array(FILE_CHUNK_BYTES)),
    async (idx, data) => exactStore.set(idx, data)
  );
  assert.equal(resExact.chunkCount, 1);
  assert.equal(exactStore.size, 1);

  // 512 KB + 1 byte -> 2 blocos
  const plusOneStore = new Map();
  const resPlusOne = await uploadFileInChunks(
    makeMockFile(new Uint8Array(FILE_CHUNK_BYTES + 1)),
    async (idx, data) => plusOneStore.set(idx, data)
  );
  assert.equal(resPlusOne.chunkCount, 2);
  assert.equal(plusOneStore.size, 2);
});

test('uploadFileInChunks reporta via onChunkWritten os blocos gravados antes de uma falha parcial', async () => {
  // 4 blocos (lote 1: 0,1,2 | lote 2: 3) -> falha no bloco 3 após gravar 0,1,2
  const file = makeMockFile(new Uint8Array(FILE_CHUNK_BYTES * 3 + 10));
  const written = [];

  await assert.rejects(
    () =>
      uploadFileInChunks(
        file,
        async (idx) => {
          if (idx === 3) throw new Error('Falha de rede simulada');
        },
        null,
        (idx) => written.push(idx)
      ),
    /Falha de rede simulada/
  );

  assert.deepEqual([...written].sort((a, b) => a - b), [0, 1, 2]);
});

test('downloadFileFromChunks falha com mensagem clara quando um bloco está ausente ou expirado', async () => {
  await assert.rejects(
    () =>
      downloadFileFromChunks(3, 'image/png', async (idx) => {
        if (idx === 1) return null;
        return 'AQID';
      }),
    /Bloco 1 ausente ou expirado/
  );
});

test('deleteFileChunks remove todos os blocos em paralelo e tolera erros individuais', async () => {
  const deleted = [];
  await deleteFileChunks(8, async (idx) => {
    if (idx === 2 || idx === 5) throw new Error('Já removido');
    deleted.push(idx);
  });

  assert.deepEqual([...deleted].sort((a, b) => a - b), [0, 1, 3, 4, 6, 7]);
});
