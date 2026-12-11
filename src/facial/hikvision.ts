/**
 * Cliente da API ISAPI dos terminais de reconhecimento facial Hikvision
 * (testado contra a linha Value Series / MinMoe, ex.: DS-K1T343MWX).
 *
 * O SchoolPass usa o terminal apenas para IDENTIFICAR a pessoa: ele reconhece o rosto
 * e envia o número de cartão da pessoa pela saída Wiegand para a placa da catraca Henry,
 * que trata como um cartão lido. Quem decide e libera continua sendo a Henry/SchoolPass.
 *
 * Cada pessoa vira um "usuário" no terminal com employeeNo = id da pessoa no SchoolPass,
 * um cartão (o número que sai no Wiegand) e uma foto de rosto.
 */
import { randomBytes } from 'node:crypto';
import { ClienteDigest, type OpcoesDigest, type RespostaHttp } from './digest.js';

export class ErroHikvision extends Error {
  constructor(msg: string, public status: number, public codigo?: string) { super(msg); }
}

export interface UsuarioFacial {
  empregado: string;          // employeeNo
  nome: string;
  validoAte: string | null;   // 'AAAA-MM-DD' ou null = sem validade
}

export interface InfoTerminal {
  modelo: string | null;
  serie: string | null;
  firmware: string | null;
  nome: string | null;
}

/** Interface usada pela sincronização (permite trocar por um falso nos testes). */
export interface TerminalFacial {
  info(): Promise<InfoTerminal>;
  salvarUsuario(u: UsuarioFacial): Promise<void>;
  trocarCartao(empregado: string, cartao: string): Promise<void>;
  salvarFace(empregado: string, jpeg: Buffer): Promise<void>;
  removerFace(empregado: string): Promise<void>;
  removerUsuario(empregado: string): Promise<void>;
  configurarWiegandSaida(bits: 26 | 34): Promise<void>;
}

const MENSAGENS: Record<string, string> = {
  badAuthorization: 'usuário ou senha do terminal incorretos',
  'Invalid Operation': 'operação não suportada por este terminal',
  notSupport: 'função não suportada por este terminal',
  employeeNoAlreadyExist: 'usuário já existe no terminal',
  cardNoAlreadyExist: 'este número de cartão já está com outra pessoa no terminal',
  faceLibraryFull: 'memória de rostos do terminal cheia',
  deviceUserAlreadyExistFace: 'esta pessoa já tem um rosto cadastrado no terminal',
  faceScoreTooLow: 'foto com qualidade baixa: rosto pequeno, escuro ou desfocado',
  noFace: 'nenhum rosto encontrado na foto',
  multiFace: 'mais de um rosto na foto',
  picSizeTooLarge: 'foto grande demais para o terminal (use até 200 KB)',
  pictureSizeExceedLimit: 'foto grande demais para o terminal (use até 200 KB)',
  modelingFailed: 'o terminal não conseguiu modelar o rosto: use uma foto de frente, nítida e bem iluminada',
};

const validadeHik = (data: string | null) => (data ? `${data}T23:59:59` : '2037-12-31T23:59:59');

/** Nome no terminal: no máximo 32 caracteres. */
const nomeHik = (nome: string) => [...nome.trim()].slice(0, 32).join('');

export class ClienteHikvision implements TerminalFacial {
  private http: ClienteDigest;

  constructor(op: OpcoesDigest) {
    this.http = new ClienteDigest(op);
  }

  /** Interpreta a resposta (JSON ou XML) e lança ErroHikvision se não for sucesso. */
  static verificar(r: RespostaHttp): unknown {
    const texto = r.corpo.toString('utf8');
    let json: Record<string, unknown> | null = null;
    try { json = texto ? JSON.parse(texto) : null; } catch { /* XML ou vazio */ }
    const xml = (tag: string) => texto.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1];
    const statusCode = json?.statusCode ?? xml('statusCode'); // ausente em respostas de consulta
    const sub = String(json?.subStatusCode ?? xml('subStatusCode') ?? '');
    const desc = String(json?.errorMsg ?? json?.statusString ?? xml('statusString') ?? '');
    if (r.status === 401) throw new ErroHikvision(MENSAGENS.badAuthorization, 401, 'badAuthorization');
    if (r.status >= 300 || (statusCode !== undefined && Number(statusCode) !== 1)) {
      const msg = MENSAGENS[sub] ?? MENSAGENS[desc] ?? ([desc, sub].filter(Boolean).join(': ') || `HTTP ${r.status}`);
      throw new ErroHikvision(msg, r.status, sub || desc || undefined);
    }
    return json ?? texto;
  }

  private async json(metodo: string, caminho: string, corpo?: unknown): Promise<unknown> {
    const r = await this.http.requisitar(metodo, caminho,
      corpo === undefined ? undefined : Buffer.from(JSON.stringify(corpo)), 'application/json');
    return ClienteHikvision.verificar(r);
  }

  /** Tenta o primeiro caminho; se o firmware não tiver essa função, usa o segundo. */
  private async comAlternativa<T>(principal: () => Promise<T>, alternativa: () => Promise<T>): Promise<T> {
    try {
      return await principal();
    } catch (e) {
      if (e instanceof ErroHikvision && (e.status === 404 || e.status === 405 ||
          /notSupport|Invalid Operation|invalidOperation|methodNotAllowed/i.test(e.codigo ?? ''))) return alternativa();
      throw e;
    }
  }

  async info(): Promise<InfoTerminal> {
    const r = await this.http.requisitar('GET', '/ISAPI/System/deviceInfo');
    const texto = String(ClienteHikvision.verificar(r));
    const tag = (t: string) => texto.match(new RegExp(`<${t}>([^<]*)</${t}>`))?.[1] ?? null;
    return { modelo: tag('model'), serie: tag('serialNumber'), firmware: tag('firmwareVersion'), nome: tag('deviceName') };
  }

  async salvarUsuario(u: UsuarioFacial): Promise<void> {
    const corpo = {
      UserInfo: {
        employeeNo: u.empregado,
        name: nomeHik(u.nome),
        userType: 'normal',
        Valid: { enable: true, beginTime: '2020-01-01T00:00:00', endTime: validadeHik(u.validoAte), timeType: 'local' },
        doorRight: '1',
        RightPlan: [{ doorNo: 1, planTemplateNo: '1' }],
      },
    };
    await this.comAlternativa(
      () => this.json('PUT', '/ISAPI/AccessControl/UserInfo/SetUp?format=json', corpo).then(() => undefined),
      async () => {
        try {
          await this.json('POST', '/ISAPI/AccessControl/UserInfo/Record?format=json', corpo);
        } catch (e) {
          if (!(e instanceof ErroHikvision && e.codigo === 'employeeNoAlreadyExist')) throw e;
          await this.json('PUT', '/ISAPI/AccessControl/UserInfo/Modify?format=json', corpo);
        }
      },
    );
  }

  /** Remove os cartões que a pessoa tinha no terminal e grava o novo. */
  async trocarCartao(empregado: string, cartao: string): Promise<void> {
    try {
      await this.json('PUT', '/ISAPI/AccessControl/CardInfo/Delete?format=json',
        { CardInfoDelCond: { EmployeeNoList: [{ employeeNo: empregado }] } });
    } catch { /* pessoa ainda sem cartão no terminal */ }
    await this.json('POST', '/ISAPI/AccessControl/CardInfo/Record?format=json',
      { CardInfo: { employeeNo: empregado, cardNo: cartao, cardType: 'normalCard' } });
  }

  private multipart(dados: object, jpeg: Buffer): { corpo: Buffer; tipo: string } {
    const limite = `----schoolpass${randomBytes(8).toString('hex')}`;
    const corpo = Buffer.concat([
      Buffer.from(`--${limite}\r\nContent-Disposition: form-data; name="FaceDataRecord";\r\nContent-Type: application/json\r\n\r\n` +
        `${JSON.stringify(dados)}\r\n--${limite}\r\nContent-Disposition: form-data; name="img"; filename="rosto.jpg";\r\n` +
        `Content-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`),
      jpeg,
      Buffer.from(`\r\n--${limite}--\r\n`),
    ]);
    return { corpo, tipo: `multipart/form-data; boundary=${limite}` };
  }

  async salvarFace(empregado: string, jpeg: Buffer): Promise<void> {
    const dados = { faceLibType: 'blackFD', FDID: '1', FPID: empregado };
    const enviar = async (metodo: string, caminho: string) => {
      const m = this.multipart(dados, jpeg);
      ClienteHikvision.verificar(await this.http.requisitar(metodo, caminho, m.corpo, m.tipo));
    };
    await this.comAlternativa(
      () => enviar('PUT', '/ISAPI/Intelligent/FDLib/FDSetUp?format=json'),
      async () => {
        try { await this.removerFace(empregado); } catch { /* não tinha rosto */ }
        await enviar('POST', '/ISAPI/Intelligent/FDLib/FaceDataRecord?format=json');
      },
    );
  }

  async removerFace(empregado: string): Promise<void> {
    await this.json('PUT', '/ISAPI/Intelligent/FDLib/FDSearch/Delete?format=json&FDID=1&faceLibType=blackFD',
      { FPID: [{ value: empregado }] });
  }

  /** Apagar o usuário apaga também o cartão e o rosto dele no terminal. */
  async removerUsuario(empregado: string): Promise<void> {
    await this.json('PUT', '/ISAPI/AccessControl/UserInfo/Delete?format=json',
      { UserInfoDelCond: { EmployeeNoList: [{ employeeNo: empregado }] } });
  }

  /** Coloca a porta Wiegand como SAÍDA, para enviar o cartão reconhecido à placa da catraca. */
  async configurarWiegandSaida(bits: 26 | 34): Promise<void> {
    const caminho = '/ISAPI/AccessControl/WiegandCfg/wiegandNo/1?format=json';
    let atual: Record<string, unknown> = {};
    try {
      const r = (await this.json('GET', caminho)) as { WiegandCfg?: Record<string, unknown> };
      atual = r?.WiegandCfg ?? {};
    } catch { /* alguns firmwares não leem; seguimos com os campos mínimos */ }
    await this.json('PUT', caminho, {
      WiegandCfg: { ...atual, communicateDirection: 'send', wiegandMode: bits === 34 ? 'wiegand34' : 'wiegand26' },
    });
  }
}
