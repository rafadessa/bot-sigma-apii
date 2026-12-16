require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

// ==========================================================
// COLOQUE AQUI OS NOMES (OU PARTES DO NOME/EMAIL) DE CADA PAINEL
// Exemplo: ['plus tv', 'fran'] ou deixe vazio para apenas listar
// ==========================================================
const REVENDAS_LIFE = [
  // 'nome_da_revenda_life_1',
];

const REVENDAS_SLIM = [
  // 'plus tv',
  // 'natv',
];

async function run() {
  try {
    console.log('🔎 Verificando revendas cadastradas...\n');

    for (const term of REVENDAS_LIFE) {
      const res = await pool.query(
        `UPDATE resellers
         SET hd_player_host = 'http://bsinxx.cc',
             sigma_base_url = 'https://life.sigma.vin'
         WHERE LOWER(COALESCE(name, '')) LIKE $1
            OR LOWER(COALESCE(email, '')) LIKE $1
            OR id::text = $2
         RETURNING id, name`,
        [`%${term.toLowerCase()}%`, term]
      );
      console.log(`✅ [LIFE] "${term}" -> ${res.rowCount} revenda(s) atualizada(s)`);
    }

    for (const term of REVENDAS_SLIM) {
      const res = await pool.query(
        `UPDATE resellers
         SET hd_player_host = 'http://plus.lat',
             sigma_base_url = NULL
         WHERE LOWER(COALESCE(name, '')) LIKE $1
            OR LOWER(COALESCE(email, '')) LIKE $1
            OR id::text = $2
         RETURNING id, name`,
        [`%${term.toLowerCase()}%`, term]
      );
      console.log(`✅ [SLIM] "${term}" -> ${res.rowCount} revenda(s) atualizada(s)`);
    }

    const { rows } = await pool.query(`
      SELECT
        id,
        name,
        hd_player_host,
        sigma_base_url,
        CASE
          WHEN LOWER(COALESCE(sigma_base_url, '')) LIKE '%life.sigma.vin%'
            OR LOWER(COALESCE(hd_player_host, '')) LIKE '%bsinxx.cc%'
            OR UPPER(COALESCE(custom_apps::text, '')) LIKE '%BLACK PRO%'
          THEN 'LIFE'
          ELSE 'SLIM'
        END AS painel
      FROM resellers
      ORDER BY name ASC
    `);

    console.log('\n📋 ESTADO ATUAL DAS REVENDAS:');
    rows.forEach((r) => {
      console.log(`- [${r.painel}] ${r.name} | Host: ${r.hd_player_host || '(vazio)'} | ID: ${r.id}`);
    });
  } catch (err) {
    console.error('❌ Erro:', err.message);
  } finally {
    await pool.end();
  }
}

run();