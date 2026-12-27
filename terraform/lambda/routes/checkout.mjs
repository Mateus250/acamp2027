// Rota POST /checkout (ou /api/checkout) -> Gera link de pagamento na InfinitePay
import { json } from '../utils/response.mjs';
import { log, logError } from '../utils/logger.mjs';
import { createCheckoutLink } from '../services/infinitepay.mjs';
import { findAcampanteByCodigo } from '../services/supabase.mjs';

function extractCpfFromObs(obs) {
  if (!obs || typeof obs !== 'string') return null;
  const match = obs.match(/CPF:\s*(\d{11})/i) || obs.match(/CPF:\s*([\d\.\-]{14})/i);
  return match ? match[1].replace(/\D/g, '') : null;
}

export async function handleCheckout(body, env, requestId) {
  log('CHECKOUT', `[${requestId}] Iniciando geração de link de checkout...`, body);
  let { codigo, nome, valor, email, telefone, phone, documento, cpf, customer } = body;

  if (!codigo) {
    logError('CHECKOUT', `[${requestId}] Validação falhou: codigo ausente`, { codigo });
    return json(400, { error: 'codigo é obrigatório.' });
  }

  if (!env.INFINITEPAY_API_KEY) {
    logError('CHECKOUT', `[${requestId}] INFINITEPAY_API_KEY não configurada`);
    return json(500, {
      error: 'INFINITEPAY_API_KEY não configurada no backend.',
      dica: 'Adicione a secret INFINITEPAY_API_KEY no GitHub Secrets ou no Terraform.'
    });
  }

  // Tenta enriquecer os dados do cliente buscando no banco caso não tenham sido todos passados
  let docFinal = documento || cpf || (customer && (customer.document || customer.cpf));
  let emailFinal = email || (customer && customer.email);
  let telFinal = telefone || phone || (customer && (customer.phone || customer.phone_number));
  let nomeFinal = nome || (customer && customer.name);

  /* O VALOR A COBRAR VEM SEMPRE DO BANCO (o que falta pagar nas parcelas), nunca do navegador.
     Assim, se o admin alterar o valor de uma parcela, todo link novo já sai com o valor novo. */
  if (env.SUPABASE_URL && env.supabaseReadAuthKey) {
    try {
      const acampante = await findAcampanteByCodigo({
        supabaseUrl: env.SUPABASE_URL,
        authKey: env.supabaseReadAuthKey,
        codigo,
        requestId
      });
      if (!acampante) {
        logError('CHECKOUT', `[${requestId}] Inscrição não encontrada para o código ${codigo}`);
        return json(404, { error: 'Inscrição não encontrada.' });
      }
      const parc = Array.isArray(acampante.parcelas) ? acampante.parcelas : [];
      const total = parc.reduce((t, p) => t + (Number(p.valor) || 0), 0);
      const pago = parc.reduce((t, p) => t + Math.min(Number(p.pago) || 0, Number(p.valor) || 0), 0);
      const falta = Math.max(0, total - pago);
      if (falta <= 0) return json(409, { error: 'Esta inscrição já está paga.' });
      if (Number(valor) !== falta) log('CHECKOUT', `[${requestId}] Valor do navegador (${valor}) trocado pelo valor do banco (${falta})`);
      valor = falta;
      if (acampante) {
        nomeFinal = nomeFinal || acampante.nome;
        emailFinal = emailFinal || acampante.email;
        telFinal = telFinal || acampante.telefone;
        docFinal = docFinal || acampante.documento || extractCpfFromObs(acampante.obs);
        log('CHECKOUT', `[${requestId}] Dados recuperados do Supabase: Nome='${nomeFinal}', Email='${emailFinal}', CPF='${docFinal ? '***' : 'não encontrado'}'`);
      }
    } catch (e) {
      logError('CHECKOUT', `[${requestId}] Erro ao buscar a inscrição:`, e.message);
      return json(503, { error: 'Não foi possível conferir o valor da inscrição agora. Tente de novo em instantes.' });
    }
  } else {
    return json(500, { error: 'Supabase não configurado no backend: não dá para conferir o valor.' });
  }

  const customerData = {
    name: nomeFinal,
    email: emailFinal,
    phone_number: telFinal,
    document: docFinal
  };

  try {
    const res = await createCheckoutLink({
      apiKey: env.INFINITEPAY_API_KEY,
      siteUrl: env.SITE_URL,
      codigo,
      nome: nomeFinal,
      valor,
      customer: customerData,
      webhookSecret: env.INFINITEPAY_WEBHOOK_SECRET,
      requestId
    });

    if (!res.ok) {
      return json(res.status || 500, {
        error: 'Erro retornado pela InfinitePay',
        status: res.status,
        details: res.data
      });
    }

    log('CHECKOUT', `[${requestId}] Link gerado com sucesso: ${res.url}`);
    return json(200, {
      ok: true,
      url: res.url,
      order_nsu: codigo,
      raw: res.raw
    });
  } catch (err) {
    logError('CHECKOUT', `[${requestId}] Exceção no fluxo de checkout:`, err);
    return json(500, { error: err.message, stack: err.stack });
  }
}
