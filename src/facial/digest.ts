/**
 * Requisições HTTP com autenticação Digest (RFC 7616, MD5 + qop=auth),
 * que é o que os terminais Hikvision exigem na API ISAPI.
 *
 * Usa node:http/https em vez de fetch para aceitar o certificado autoassinado
 * dos equipamentos quando o terminal está em HTTPS.
 */
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

export interface RespostaHttp {
  status: number;
  cabecalhos: http.IncomingHttpHeaders;
  corpo: Buffer;
}

export interface OpcoesDigest {
  host: string;
  porta: number;
  https?: boolean;
  usuario: string;
  senha: string;
  tempoLimiteMs?: number;
}

interface Desafio {
  realm: string;
  nonce: string;
  qop?: string;
  opaque?: string;
  algorithm?: string;
}

const md5 = (s: string) => createHash('md5').update(s).digest('hex');

export function lerDesafio(cabecalho: string | undefined): Desafio | null {
  if (!cabecalho || !/^Digest\s/i.test(cabecalho)) return null;
  const campos: Record<string, string> = {};
  for (const m of cabecalho.slice(7).matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)) {
    campos[m[1].toLowerCase()] = m[2] ?? m[3];
  }
  if (!campos.realm || !campos.nonce) return null;
  return { realm: campos.realm, nonce: campos.nonce, qop: campos.qop, opaque: campos.opaque, algorithm: campos.algorithm };
}

export class ClienteDigest {
  private desafio: Desafio | null = null;
  private nc = 0;

  constructor(private op: OpcoesDigest) {}

  private autorizacao(metodo: string, caminho: string): string | undefined {
    const d = this.desafio;
    if (!d) return undefined;
    const ha1 = md5(`${this.op.usuario}:${d.realm}:${this.op.senha}`);
    const ha2 = md5(`${metodo}:${caminho}`);
    const partes = [
      `username="${this.op.usuario}"`, `realm="${d.realm}"`, `nonce="${d.nonce}"`, `uri="${caminho}"`,
    ];
    if (d.qop && /\bauth\b/.test(d.qop)) {
      const nc = (++this.nc).toString(16).padStart(8, '0');
      const cnonce = randomBytes(8).toString('hex');
      partes.push(`qop=auth`, `nc=${nc}`, `cnonce="${cnonce}"`,
        `response="${md5(`${ha1}:${d.nonce}:${nc}:${cnonce}:auth:${ha2}`)}"`);
    } else {
      partes.push(`response="${md5(`${ha1}:${d.nonce}:${ha2}`)}"`);
    }
    if (d.opaque) partes.push(`opaque="${d.opaque}"`);
    if (d.algorithm) partes.push(`algorithm=${d.algorithm}`);
    return `Digest ${partes.join(', ')}`;
  }

  private enviar(metodo: string, caminho: string, corpo: Buffer | undefined, tipo: string | undefined): Promise<RespostaHttp> {
    const mod = this.op.https ? https : http;
    const cabecalhos: Record<string, string | number> = {};
    const auth = this.autorizacao(metodo, caminho);
    if (auth) cabecalhos.authorization = auth;
    if (corpo) { cabecalhos['content-length'] = corpo.length; if (tipo) cabecalhos['content-type'] = tipo; }
    return new Promise((ok, falha) => {
      const req = mod.request({
        host: this.op.host, port: this.op.porta, method: metodo, path: caminho, headers: cabecalhos,
        rejectUnauthorized: false, // equipamentos locais usam certificado autoassinado
        timeout: this.op.tempoLimiteMs ?? 15_000,
      }, (res) => {
        const pedacos: Buffer[] = [];
        res.on('data', (p: Buffer) => pedacos.push(p));
        res.on('end', () => ok({ status: res.statusCode ?? 0, cabecalhos: res.headers, corpo: Buffer.concat(pedacos) }));
        res.on('error', falha);
      });
      req.on('timeout', () => req.destroy(new Error(`sem resposta de ${this.op.host}:${this.op.porta}`)));
      req.on('error', (e: NodeJS.ErrnoException) => {
        const amigavel: Record<string, string> = {
          ECONNREFUSED: `conexão recusada em ${this.op.host}:${this.op.porta}`,
          EHOSTUNREACH: `terminal ${this.op.host} inalcançável na rede`,
          ENETUNREACH: `rede de ${this.op.host} inalcançável`,
        };
        falha(new Error(amigavel[e.code ?? ''] ?? e.message));
      });
      if (corpo) req.write(corpo);
      req.end();
    });
  }

  /** Faz a requisição; se o terminal pedir autenticação (401), responde ao desafio e repete uma vez. */
  async requisitar(metodo: string, caminho: string, corpo?: Buffer, tipo?: string): Promise<RespostaHttp> {
    let r = await this.enviar(metodo, caminho, corpo, tipo);
    if (r.status === 401) {
      const d = lerDesafio(String(r.cabecalhos['www-authenticate'] ?? ''));
      if (!d) return r;
      this.desafio = d; this.nc = 0;
      r = await this.enviar(metodo, caminho, corpo, tipo);
    }
    return r;
  }
}
