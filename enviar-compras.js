const crypto = require('crypto');

// ================= CONFIGURAÇÃO =================
const PIXEL_ID = '2327646094698026';
const ACCESS_TOKEN = 'EAGfZC7HvNkfQBTFUYb3rWrguAWAjqK41QEwk6NNIZCUjiJrQDlskuNr2Ni4kZCFsIcAnzeifBfnChKc5XZABGEewislRNQ8GeRXfD1sjzNhGreZCa3SrDgbpsqqASjDvpIlK4DJj2JH4VbakjTL0bDZBaHGeZCp9IsnbiDgr1fLPkFzRdTHkDqflZCECQZCYotkJwxQZDZD'; // Token gerado no Gerenciador de Eventos
const VALOR_PADRAO = 29.90;

// Para testar antes, cole o código da aba "Eventos de teste" (ex: 'TEST12345').
// Para enviar de verdade, deixe vazio: ''
const TEST_EVENT_CODE = '';

const telefones = [
  '37991257987', '66999049327', '91989374325', '11954412436', '43996500138',
  '66992598488', '12987061501', '41988644792', '61999569289', '41995529112',
  '11998328689', '83991405083', '27999962289', '12981636962', '16992300744',
  '16992300711', '61982663104', '15996406670', '81997065582', '21979075226',
  '54996581112', '19989781010', '95991248487', '81993897207', '21966095776',
  '22998100056', '21969783205', '27997767505', '69992228120', '11962358334',
  '27988081229', '11919660410', '94984482053', '41999826239', '41988841232',
  '92993713945', '87999651930', '41998040468', '63981132534', '21992091008',
  '11945980533', '27996237147', '11990170353', '51993774996', '55991420119',
  '37999451267', '64992706940', '13974069263', '34991769056', '67992935002',
  '94984036797', '11989366474', '31991660185', '44988686856', '15997439298',
  '43988518006', '18996699711', '91999156783', '41989036383', '11916207721',
  '24992263644', '93991429601', '11989155873', '11959572804', '67998889152',
  '96999083776', '11998256846', '11957915069', '32998229198', '51992996281',
  '21986470363', '83981548442', '11951480193', '33998230851', '44998107940',
  '41998858953', '31975974308', '47997014930', '11916064157', '11939538133',
  '21975075771', '11983762127', '69984399354', '98984856998', '11947960686',
  '19991608194', '95991631435', '32999487391', '61994363807', '81999607812',
  '21990229397', '51992981996', '65993247728', '21996021243', '17988402889',
  '21995246461', '22997121842', '98985182937', '65993410930', '11947467695',
  '51981464693', '19991292179', '94992482849', '51991045139', '31992018695',
  '11958972558', '92988287560', '19995947485', '41998581604', '21988468608',
  '92981532144', '21975178268', '19996902540', '11985280900', '67981315134',
  '21979473652', '67993477843', '63992137102', '14996138733', '67992394638',
  '22997374718', '41999990828', '19998978932', '11939405623', '18996195368',
  '49998119333', '67998122550'
];
// ================================================

function hashSHA256(texto) {
  return crypto.createHash('sha256').update(texto).digest('hex');
}

function normalizarTelefone(tel) {
  let limpo = tel.replace(/\D/g, '');
  if (limpo.length === 10 || limpo.length === 11) {
    limpo = '55' + limpo;
  }
  return limpo;
}

async function enviarLote() {
  const agora = Math.floor(Date.now() / 1000);

  // Distribui os horários dentro das últimas horas para respeitar a janela de 7 dias da Meta
  const data = telefones.map((tel, index) => {
    const telefoneNormalizado = normalizarTelefone(tel);
    const eventTime = agora - (index * 300); // 5 minutos de diferença entre cada evento

    return {
      event_name: 'Purchase',
      event_time: eventTime,
      event_id: `lote_inicial_${telefoneNormalizado}`,
      action_source: 'chat',
      user_data: {
        ph: [hashSHA256(telefoneNormalizado)],
        country: [hashSHA256('br')],
      },
      custom_data: {
        currency: 'BRL',
        value: VALOR_PADRAO,
      },
    };
  });

  const payload = { data };
  if (TEST_EVENT_CODE) {
    payload.test_event_code = TEST_EVENT_CODE;
  }

  const url = `https://graph.facebook.com/v21.0/${PIXEL_ID}/events?access_token=${ACCESS_TOKEN}`;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    const resultado = await response.json();

    if (response.ok) {
      console.log(`✅ ${telefones.length} compras (R$ ${VALOR_PADRAO.toFixed(2)} cada) enviadas com sucesso!`);
      console.log(resultado);
    } else {
      console.error('❌ Erro ao enviar para a Meta:');
      console.error(JSON.stringify(resultado, null, 2));
    }
  } catch (err) {
    console.error('❌ Erro de conexão:', err.message);
  }
}

enviarLote();
