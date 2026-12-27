# PassaFácil — Transferência Segura PC ↔ Celular

Aplicativo web **PWA** (HTML5, CSS3 e JavaScript puro com ES Modules via CDN) para sincronizar textos, links, trechos de código e anotações rápidas entre computador e celular — com modo **Entrega Segura** por código de 6 dígitos para acessar conteúdos em PCs de terceiros **sem precisar fazer login**.

100% compatível com **GitHub Pages**, **Netlify** e o plano gratuito **Spark** do Firebase Firestore.

## Recursos

- **Modo Pessoal (Autenticado):** área de transferência sincronizada em tempo real (`onSnapshot`), detecção automática de tipo (`LINK`, `TEXTO`, `NOTA`), destaque monoespaçado para códigos, horário relativo, cópia em 1 clique e conversão direta para Entrega Segura.
- **Entrega Segura (Sem login para receber):** gera código aleatório de 6 dígitos (`842-190`), escolha de validade (`10 min`, `1h` ou `24h`), opção **Autodestruir ao abrir**, contagem regressiva em tempo real, link direto (`?code=...`) e **QR Code**.
- **PWA Instalável no Android:** `manifest.json` standalone, ícones `192x192` e `512x512`, Service Worker (`sw.js`) com cache dos arquivos estáticos.
- **Modo Demonstração Local:** funciona imediatamente ao abrir o app antes mesmo de configurar o Firebase, usando `localStorage` para você testar todos os fluxos.

## Configuração do Firebase (Plano Gratuito Spark)

1. Crie um projeto no [Firebase Console](https://console.firebase.google.com/).
2. Em **Authentication > Sign-in method**, ative **Google** e/ou **E-mail/senha**.
   - Adicione o domínio do GitHub Pages ou Netlify em **Authentication > Settings > Authorized domains**.
3. Em **Firestore Database**, crie o banco de dados em modo produção.
4. Na aba **Regras (Rules)**, cole o conteúdo de [`firestore.rules`](./firestore.rules) (também comentado no topo de [`app.js`](./app.js)) e publique.
5. **Ative a política TTL (expiração automática):**
   - Acesse **Firestore Database > Time-to-live (TTL)** > **Criar política**.
   - **Collection group:** `drops`
   - **Timestamp field:** `expiresAt`
6. Em **Configurações do Projeto > Seus aplicativos > Web**, copie o objeto `firebaseConfig` e cole em [`app.js`](./app.js).

## Como hospedar

- **GitHub Pages:** faça push da branch `main` e ative **Settings > Pages > Deploy from a branch (`main` / `/root`)**.
- **Netlify:** arraste a pasta do projeto ou conecte o repositório (sem comando de build; diretório de publicação `.`).
