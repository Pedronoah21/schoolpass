/**
 * Terminal Hikvision de mentira para os testes: fala ISAPI com autenticação Digest
 * e guarda usuários, cartões e rostos em memória.
 */
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const md5 = (s: string) => createHash('md5').update(s).digest('hex');

export class HikvisionFalso {
  usuarios = new Map<string, { nome: string; fim: string }>();
  cartoes = new Map<string, string>();           // cardNo → employeeNo
  faces = new Map<string, Buffer>();             // employeeNo → jpeg
  wiegand: Record<string, unknown> = { wiegandNo: 1, communicateDirection: 'receive', wiegandMode: 'wiegand26' };
  /** Simula firmware antigo, sem as rotas SetUp. */
  semSetUp = false;
  /** Rejeita a foto deste employeeNo como sem rosto. */
  fotoRuim = new Set<string>();
  requisicoes: string[] = [];

  private nonce = randomBytes(8).toString('hex');
  private servidor = http.createServer((req, res) => this.tratar(req, res));

  constructor(private usuario = 'admin', private senha = 'Senha123') {}

  async escutar(): Promise<number> {
    await new Promise<void>((ok) => this.servidor.listen(0, '127.0.0.1', ok));
    return (this.servidor.address() as AddressInfo).port;
  }

  fechar(): Promise<void> {
    return new Promise((ok) => this.servidor.close(() => ok()));
  }

  private autenticado(req: http.IncomingMessage): boolean {
    const h = req.headers.authorization ?? '';
    if (!h.startsWith('Digest ')) return false;
    const c: Record<string, string> = {};
    for (const m of h.slice(7).matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)) c[m[1]] = m[2] ?? m[3];
    if (c.username !== this.usuario || c.nonce !== this.nonce || c.uri !== req.url) return false;
    const ha1 = md5(`${this.usuario}:Hik:${this.senha}`);
    const ha2 = md5(`${req.method}:${req.url}`);
    return c.response === md5(`${ha1}:${c.nonce}:${c.nc}:${c.cnonce}:${c.qop}:${ha2}`);
  }

  private tratar(req: http.IncomingMessage, res: http.ServerResponse): void {
    const pedacos: Buffer[] = [];
    req.on('data', (p: Buffer) => pedacos.push(p));
    req.on('end', () => {
      if (!this.autenticado(req)) {
        res.writeHead(401, { 'www-authenticate': `Digest qop="auth", realm="Hik", nonce="${this.nonce}", stale="FALSE"` });
        res.end('<ResponseStatus><statusCode>4</statusCode><subStatusCode>badAuthorization</subStatusCode></ResponseStatus>');
        return;
      }
      const corpo = Buffer.concat(pedacos);
      const caminho = (req.url ?? '').split('?')[0];
      this.requisicoes.push(`${req.method} ${caminho}`);
      const ok = (extra: object = {}) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ statusCode: 1, statusString: 'OK', subStatusCode: 'ok', ...extra })); };
      const erro = (status: number, sub: string) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ statusCode: 4, statusString: 'Invalid Operation', subStatusCode: sub })); };
      const json = () => JSON.parse(corpo.toString('utf8') || '{}');
      const rota = `${req.method} ${caminho}`;

      switch (rota) {
        case 'GET /ISAPI/System/deviceInfo':
          res.writeHead(200, { 'content-type': 'application/xml' });
          return void res.end('<DeviceInfo><deviceName>Portaria</deviceName><model>DS-K1T343MWX</model><serialNumber>FALSO123</serialNumber><firmwareVersion>V3.14.0</firmwareVersion></DeviceInfo>');
        case 'PUT /ISAPI/AccessControl/UserInfo/SetUp':
          if (this.semSetUp) return erro(403, 'notSupport');
          return this.gravarUsuario(json().UserInfo), ok();
        case 'POST /ISAPI/AccessControl/UserInfo/Record': {
          const u = json().UserInfo;
          if (this.usuarios.has(u.employeeNo)) return erro(400, 'employeeNoAlreadyExist');
          return this.gravarUsuario(u), ok();
        }
        case 'PUT /ISAPI/AccessControl/UserInfo/Modify':
          return this.gravarUsuario(json().UserInfo), ok();
        case 'PUT /ISAPI/AccessControl/UserInfo/Delete':
          for (const { employeeNo } of json().UserInfoDelCond.EmployeeNoList) {
            this.usuarios.delete(employeeNo); this.faces.delete(employeeNo);
            for (const [c, e] of this.cartoes) if (e === employeeNo) this.cartoes.delete(c);
          }
          return ok();
        case 'PUT /ISAPI/AccessControl/CardInfo/Delete':
          for (const { employeeNo } of json().CardInfoDelCond.EmployeeNoList) {
            for (const [c, e] of this.cartoes) if (e === employeeNo) this.cartoes.delete(c);
          }
          return ok();
        case 'POST /ISAPI/AccessControl/CardInfo/Record': {
          const c = json().CardInfo;
          if (!this.usuarios.has(c.employeeNo)) return erro(400, 'employeeNoNotExist');
          if (this.cartoes.has(c.cardNo)) return erro(400, 'cardNoAlreadyExist');
          this.cartoes.set(c.cardNo, c.employeeNo);
          return ok();
        }
        case 'PUT /ISAPI/Intelligent/FDLib/FDSetUp':
          if (this.semSetUp) return erro(403, 'notSupport');
          return this.gravarFace(req, corpo, ok, erro);
        case 'POST /ISAPI/Intelligent/FDLib/FaceDataRecord':
          return this.gravarFace(req, corpo, ok, erro);
        case 'PUT /ISAPI/Intelligent/FDLib/FDSearch/Delete':
          for (const { value } of json().FPID) this.faces.delete(value);
          return ok();
        case 'GET /ISAPI/AccessControl/WiegandCfg/wiegandNo/1':
          res.writeHead(200, { 'content-type': 'application/json' });
          return void res.end(JSON.stringify({ WiegandCfg: this.wiegand }));
        case 'PUT /ISAPI/AccessControl/WiegandCfg/wiegandNo/1':
          this.wiegand = json().WiegandCfg;
          return ok();
        default:
          return erro(404, 'notSupport');
      }
    });
  }

  private gravarUsuario(u: { employeeNo: string; name: string; Valid: { endTime: string } }): void {
    this.usuarios.set(u.employeeNo, { nome: u.name, fim: u.Valid.endTime });
  }

  private gravarFace(req: http.IncomingMessage, corpo: Buffer, ok: () => void, erro: (s: number, sub: string) => void): void {
    const limite = /boundary=(.+)$/.exec(req.headers['content-type'] ?? '')?.[1];
    if (!limite) return erro(400, 'badParameters');
    const texto = corpo.toString('latin1');
    const dados = JSON.parse(/name="FaceDataRecord";[\s\S]*?\r\n\r\n([\s\S]*?)\r\n--/.exec(texto)?.[1] ?? '{}');
    const ini = texto.indexOf('\r\n\r\n', texto.indexOf('name="img"')) + 4;
    const fim = texto.lastIndexOf(`\r\n--${limite}--`);
    if (this.fotoRuim.has(dados.FPID)) return erro(400, 'noFace');
    if (!this.usuarios.has(dados.FPID)) return erro(400, 'employeeNoNotExist');
    this.faces.set(dados.FPID, corpo.subarray(ini, fim));
    ok();
  }
}
