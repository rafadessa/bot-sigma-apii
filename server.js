        if (fnName === 'configurar_clouddy') {
          const contactEmail = String(args.client_email || lead.email || '').trim();

          if (String(lead.chosen_app || '').toUpperCase() !== 'CLOUDDY') {
            lead.chosen_app = 'CLOUDDY';
            await pool.query('UPDATE leads SET chosen_app = $1 WHERE id = $2', ['CLOUDDY', lead.id]);
          }

          // BLOQUEIO: Se já testou antes e não acabou de passar por recriar_teste_notifique, NUNCA reutiliza no Clouddy
          const alreadyTested = !lead._justRecreatedTest && (await hasClientAlreadyTested(activeReseller, lead));
          if (alreadyTested) {
            toolResult = JSON.stringify({
              ok: false,
              already_tested: true,
              instrucao:
                'Este cliente JÁ REALIZOU um teste anteriormente. NÃO reutilize o teste antigo no Clouddy (isso gera erro). Avise o cliente com educação que ele já realizou um teste grátis antes e pergunte se deseja ativar um plano ou se teve algum problema e não conseguiu testar.',
            });
          } else {
            if (!lead._justRecreatedTest) {
              if (!isValidEmail(contactEmail)) {
                toolResult = 'Erro: peça primeiro um e-mail válido ao cliente para liberar o teste antes de configurar o Clouddy.';
              } else {
                const autoTest = await createNatvTestForLead(activeReseller, lead, contactEmail, false);
                if (!autoTest.ok) {
                  toolResult = autoTest.already_tested
                    ? JSON.stringify({ ok: false, already_tested: true, instrucao: autoTest.error })
                    : autoTest.error || 'Erro ao gerar teste antes de configurar o Clouddy.';
                } else {
                  lead.natv_username = autoTest.usuario;
                  lead.natv_password = autoTest.senha;
                  lead.natv_domain = autoTest.dominio || lead.natv_domain;
                }
              }
            }

            if (lead.natv_username && lead.natv_password && toolResult === 'ok') {
              const waitClouddyMsg =
                'Perfeito! O acesso do *Clouddy* demora uns minutinhos para ficar pronto, já estou criando e configurando a sua lista agora. Assim que finalizar eu te mando os dados por aqui! 📺⏳';
              await sendWhatsAppWithFallback(instance, remoteJid, fallbackJid, waitClouddyMsg, key);
              await pool.query(
                `INSERT INTO messages (lead_id, sender, content) VALUES ($1, 'jose_ai', $2)`,
                [lead.id, waitClouddyMsg]
              ).catch(() => {});

              const host = getResellerHdPlayerHost(activeReseller) || lead.natv_domain;
              console.log(`☁️ [CLOUDDY] Iniciando | Painel: ${isLifeSigmaReseller(activeReseller) ? 'LIFE' : 'SLIM'} | Host: ${host} | User: ${lead.natv_username}`);
              const clouddyRes = await addPlaylistToClouddy({
                email: contactEmail,
                playlistName: activeReseller.bot_name || 'TV Online',
                m3uUrl: host,
                xtreamUser: lead.natv_username,
                xtreamPass: lead.natv_password,
              });
              if (!clouddyRes.ok) {
                console.error(`❌ [CLOUDDY FALHOU] User: ${lead.natv_username} | Host: ${host} | Erro:`, clouddyRes.error);
              }

              if (clouddyRes.ok) {
                toolResult = JSON.stringify({
                  ok: true,
                  clouddy_email: clouddyRes.clouddyEmail || clouddyRes.email,
                  clouddy_password: clouddyRes.clouddyPassword || clouddyRes.password,
                  instrucao: 'Envie exatamente este clouddy_email e clouddy_password para o cliente digitar no app Clouddy da TV e entrar, SEM colocar asteriscos em volta do e-mail ou senha. Inclua obrigatoriamente o aviso de que o aplicativo Clouddy tem um custo adicional anual de R$ 22,00 para ativar a licença do app. NÃO chame chamar_humano.',
                });
              } else {
                toolResult = JSON.stringify({
                  ok: false,
                  erro: clouddyRes.error || 'Falha na automação do Clouddy.',
                  instrucao: 'A criação automática do Clouddy falhou de vez. Somente agora chame chamar_humano para o suporte finalizar manualmente.',
                });
              }
            } else if (toolResult === 'ok') {
              toolResult = 'Erro: o teste foi criado mas não retornou usuário e senha completos para enviar ao Clouddy. Chame chamar_humano.';
            }
          }
        }