const { TelegramClient } = require("telegram");
const { StringSession } = require("telegram/sessions");
const fs = require("fs");
const path = require("path");
const readline = require("readline/promises");
const { stdin: input, stdout: output } = require("process");

// === CONFIGURAÇÕES ===
const API_ID = 12345678; // Substitua pelo seu api_id (número, sem aspas)
const API_HASH = "seu_api_hash_aqui";
const GRUPO_ALVO = ""; // Deixe vazio na 1ª execução para listar os IDs; depois cole o ID ou "@username"
const PASTA_SAIDA = path.join(__dirname, "midias");
const ARQUIVO_SESSAO = path.join(__dirname, "session.txt");
const LIMITE_MENSAGENS = 100; // Use undefined para percorrer todo o histórico
const PAUSA_MS = 1000; // Pausa de 1s entre arquivos para evitar FloodWait
// =====================

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function descobrirExtensao(message) {
  if (message.photo) return ".jpg";
  const doc = message.document;
  if (!doc) return "";

  const attrNome = doc.attributes?.find((a) => a.fileName);
  if (attrNome?.fileName) {
    const ext = path.extname(attrNome.fileName);
    if (ext) return ext;
  }

  const mapaMime = {
    "video/mp4": ".mp4",
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "audio/ogg": ".ogg",
    "audio/mpeg": ".mp3",
    "application/pdf": ".pdf",
  };
  return mapaMime[doc.mimeType] || ".bin";
}

async function main() {
  const rl = readline.createInterface({ input, output });
  const sessaoSalva = fs.existsSync(ARQUIVO_SESSAO)
    ? fs.readFileSync(ARQUIVO_SESSAO, "utf8").trim()
    : "";

  const client = new TelegramClient(
    new StringSession(sessaoSalva),
    API_ID,
    API_HASH,
    { connectionRetries: 5 }
  );

  await client.start({
    phoneNumber: async () => await rl.question("Telefone (com DDI, ex: +5551999999999): "),
    password: async () => await rl.question("Senha de verificação em 2 etapas (se tiver): "),
    phoneCode: async () => await rl.question("Código recebido no Telegram: "),
    onError: (err) => console.error("Erro no login:", err),
  });

  rl.close();

  if (!sessaoSalva) {
    fs.writeFileSync(ARQUIVO_SESSAO, client.session.save());
    console.log("Sessão salva em session.txt.");
  }

  // Carrega a lista de conversas para resolver grupos privados sem erro de entidade
  const dialogs = await client.getDialogs({});

  if (!GRUPO_ALVO) {
    console.log("\nGrupos e canais encontrados:");
    for (const d of dialogs) {
      if (d.isGroup || d.isChannel) {
        console.log(`- ${d.title} | ID: ${d.id.toString()}`);
      }
    }
    console.log("\nCopie o ID desejado para GRUPO_ALVO no código e rode novamente.");
    await client.disconnect();
    return;
  }

  const chat = dialogs.find(
    (d) =>
      d.id.toString() === GRUPO_ALVO ||
      d.entity?.username?.toLowerCase() === GRUPO_ALVO.replace("@", "").toLowerCase()
  );
  const destino = chat ? chat.entity : GRUPO_ALVO;

  if (!fs.existsSync(PASTA_SAIDA)) {
    fs.mkdirSync(PASTA_SAIDA, { recursive: true });
  }

  let baixados = 0;
  console.log(`Buscando mídias em: ${chat ? chat.title : GRUPO_ALVO}...`);

  for await (const message of client.iterMessages(destino, { limit: LIMITE_MENSAGENS })) {
    if (!message.photo && !message.document) continue;

    const ext = descobrirExtensao(message);
    const nomeArquivo = `${message.id}${ext}`;
    const caminhoCompleto = path.join(PASTA_SAIDA, nomeArquivo);

    // Pula arquivos já baixados (permite retomar ou rodar periodicamente)
    if (fs.existsSync(caminhoCompleto)) {
      continue;
    }

    try {
      console.log(`Baixando ${nomeArquivo}...`);
      await client.downloadMedia(message, { outputFile: caminhoCompleto });
      baixados++;
      await sleep(PAUSA_MS);
    } catch (err) {
      console.error(`Falha na mensagem ${message.id}:`, err.message);
    }
  }

  console.log(`\nConcluído! ${baixados} novos arquivos salvos em: ${PASTA_SAIDA}`);
  await client.disconnect();
}

main().catch(console.error);