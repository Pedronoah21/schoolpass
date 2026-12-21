# SchoolPass

Controle de acesso escolar para catracas **Henry Lumen**, com modo **online** e **offline**,
horários por turma, aviso aos pais na entrada e saída e relatório de frequência.

- Cartão RFID, digital, QR Code e reconhecimento facial (terminal Hikvision ligado por Wiegand, com cadastro sincronizado pelo SchoolPass)
- Painel web: passagens ao vivo, liberação manual, cadastros, turmas, catracas, relatórios e calendário
- Fila de avisos persistente (WhatsApp Cloud API, webhook ou console), com novas tentativas
- Simulador de catraca Lumen para testar sem o equipamento

## Como funciona

```
 Lumen (TCP 3000) ◄──── SchoolPass (servidor na rede da escola) ────► Painel web
        │                     │   SQLite (data/schoolpass.db)
        │                     └──► WhatsApp / webhook (avisos aos pais)
 Terminal facial ──HTTP──► /api/facial/reconhecimento
```

**Modo online** — a catraca pergunta ao SchoolPass a cada leitura. O SchoolPass confere cadastro,
validade, turma, horário e calendário, responde liberando ou negando e mostra uma mensagem no display
(ex.: `BEM-VINDO ANA`, `PROCURE A SECRETARIA`). Quando a catraca avisa que girou, registra a passagem
e avisa os responsáveis.

**Modo offline** — a catraca decide com a lista gravada na memória dela. O SchoolPass acerta o relógio
da catraca, importa as passagens que ela informa (sem duplicar) e gera a lista de autorizados em CSV.
Avisos de registros com mais de 30 minutos não são enviados, para não disparar uma rajada ao reconectar.

### Regras de acesso
| Quem | Regra |
|---|---|
| Aluno | Só entra/sai dentro das janelas da turma no dia; bloqueado em dias sem aula |
| Funcionário / acesso livre | Passa a qualquer hora enquanto ativo e dentro da validade |
| Visitante | Passa até a data de validade |
| Qualquer um inativo ou vencido | Negado |

Saída fora do horário mostra `PROCURE A SECRETARIA`; a secretaria libera pelo painel informando o motivo,
e os pais recebem o aviso normalmente.

## Interface

O painel segue o design system em [`design-system/schoolpass/`](design-system/schoolpass/MASTER.md),
gerado com o [UI UX Pro Max](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill): estilo
minimalista suíço, tema escuro com verde de status (e tema claro), Fira Sans + Fira Code, alta densidade.
Os ajustes específicos do painel estão em [`pages/painel.md`](design-system/schoolpass/pages/painel.md).

## Instalação

Requer Node.js 20 ou mais novo, num computador ligado à mesma rede das catracas.

```bash
git clone https://github.com/Pedronoah21/schoolpass
cd schoolpass
npm install
cp .env.example .env      # troque ADMIN_TOKEN!
npm run build
npm start                 # painel em http://IP-DO-SERVIDOR:8080
```

Para desenvolvimento: `npm run dev`. Testes: `npm test`.

### Primeiros passos no painel
1. **Turmas** → crie as turmas e marque os dias e janelas de entrada/saída.
2. **Pessoas** → cadastre alunos, adicione o número do cartão (e/ou digital, QR) e os responsáveis com WhatsApp.
3. **Catracas** → cadastre cada Lumen com IP e porta (padrão 3000) e escolha o modo.
4. **Calendário** → feriados e recessos.

## Testar sem a catraca

```bash
PORTA_SIM=3001 npm run simulador
```
Cadastre uma catraca com IP `127.0.0.1` e porta `3001` e digite no simulador:
`e 12345` (entrada), `s 12345` (saída), `d` (próxima não gira), `o 12345 e` (registro offline antigo).

## ⚠️ Validação na Lumen real (fazer antes de usar com alunos)

O protocolo TCP da Henry não é público. A implementação segue o formato de quadro usado pela família
Henry 7x/8x (STX, tamanho, corpo, checksum XOR, ETX) e códigos de bibliotecas abertas. Firmwares
diferentes podem usar outros códigos. Na instalação, com uma pessoa de teste:

1. Confira no painel se a catraca aparece **Conectada**.
2. Passe um cartão cadastrado e veja se libera **no sentido certo**. Se girar ao contrário, marque
   *sentido invertido* na catraca. Se não liberar, ajuste `liberarEntrada`/`liberarSaida` em `HENRY_CODIGOS`.
3. Veja se a passagem vira **Passou** na tela *Ao vivo*. Se ficar como *Não girou* mesmo girando, o
   firmware usa outro código de giro (`giroConcluido`) ou não avisa o giro — use `HENRY_CONFIRMA_GIRO=0`.
4. Os códigos ficam todos em [`src/henry/codigos.ts`](src/henry/codigos.ts).

O ideal é pedir ao revendedor Henry o **manual de protocolo de comunicação da Lumen**. Com ele, além
de confirmar os códigos, dá para implementar o **envio da lista de autorizados direto para a memória
da catraca** (`montarComandosCadastro` em [`src/henry/offline.ts`](src/henry/offline.ts)). Até lá, use
o botão *Baixar lista offline (CSV)* e importe pelo software de configuração da Henry.

## Avisos aos pais

| `NOTIFICACAO_CANAL` | Como funciona |
|---|---|
| `console` | Só registra no log (padrão, para testes) |
| `webhook` | `POST` JSON para `NOTIFICACAO_WEBHOOK_URL` (n8n, Zapier, bot próprio) com o campo `texto` pronto |
| `whatsapp` | WhatsApp Cloud API da Meta. Exige um modelo aprovado (padrão `aviso_catraca`) com 3 variáveis: nome do aluno, "entrou na"/"saiu da", horário |

Os avisos ficam numa fila no banco e são reenviados até 5 vezes se o envio falhar.

## Portal da escola (schoollsys)

As passagens dos **alunos** são enviadas ao [schoollsys](https://github.com/Pedronoah21/schoollsys): os pais
veem no portal a hora de entrada e saída (com notificação), a escola vê quem está na escola por turma e a
chamada já vem sugerida com quem passou na catraca.

```
SCHOOLLSYS_URL=https://schoollsys-api.onrender.com
SCHOOLLSYS_TOKEN=<o mesmo valor de SCHOOLPASS_TOKEN no schoollsys>
```

- A **matrícula** da pessoa no SchoolPass precisa ser igual à do schoollsys. Passagens com matrícula
  diferente aparecem no schoollsys em *Entrada e saída → Sem cadastro*, onde dá para ligar ao aluno certo.
- Envia logo após cada passagem e confere a fila a cada `SCHOOLLSYS_INTERVALO_S` segundos (padrão 30).
  Sem internet, as passagens esperam na fila e vão todas, em ordem, quando ela voltar; o schoollsys
  ignora repetidas. Funcionários e visitantes não são enviados.
- O cartão **Portal da escola** na tela *Ao vivo* mostra a fila e o último erro, com o botão *Enviar agora*.
- O WhatsApp aos pais continua saindo do SchoolPass, que funciona mesmo sem internet na nuvem.

## Reconhecimento facial (Hikvision via Wiegand)

O terminal facial **Hikvision** (testado para o DS-K1T343MWX) fica ao lado da catraca e só **identifica** a
pessoa: ao reconhecer o rosto, envia o **número do cartão** dela pela saída Wiegand para a entrada de leitor
externo da placa Henry. Para a catraca e para o SchoolPass é como se um cartão tivesse sido lido, então
horários da turma, aviso aos pais, relatórios e o modo offline funcionam do mesmo jeito.

```
 Rosto ─► Hikvision ──Wiegand (nº do cartão)──► Placa Henry (Leitor Ext) ──TCP──► SchoolPass
              ▲                                                                    │
              └──────── ISAPI: nomes, cartões e fotos (sincronização) ─────────────┘
```

### Ligação
1. Fonte própria de 12 V / 1 A para o terminal (não use a da placa da catraca).
2. Wiegand do terminal (**D0, D1, GND**) na entrada **Leitor Ext** da placa Henry. Confira a pinagem no
   manual da placa ou com o revendedor Henry, e se a entrada está configurada para Wiegand 26 (ou 34).
3. **Não** ligue o relé de fechadura do terminal na catraca: quem libera é a placa Henry.
4. O terminal é para ambiente interno: se a catraca fica no pátio descoberto, proteja de chuva e sol direto.

### No painel
1. **Catracas → Terminais faciais → Novo terminal**: IP, usuário/senha do terminal e Wiegand (26 ou 34).
2. Abra o terminal e use **Testar conexão** e **Colocar Wiegand como saída** (ou configure no próprio
   terminal: Wiegand → direção Saída).
3. Em **Pessoas**, envie a **foto do rosto** de cada um (de frente, boa luz). O painel reduz a foto para o
   tamanho aceito pelo terminal (até 200 KB).
4. A sincronização roda sozinha a cada `FACIAL_SINCRONIZACAO_MIN` minutos (padrão 15) e só envia o que
   mudou; o botão **Sincronizar** envia na hora. O botão **Pessoas** mostra quem está sem foto ou com erro
   (ex.: "nenhum rosto encontrado na foto").

### Números de cartão
- Cada pessoa vira um usuário no terminal com `employeeNo` = id da pessoa no SchoolPass.
- O número enviado pelo Wiegand é o primeiro cartão da pessoa que caiba no Wiegand (até 16.777.215 no W26).
- Quem não tem cartão (ou só tem um número grande demais) ganha um automático (`FACIAL_CARTAO_BASE` + id,
  ex.: 800003), que também é gravado como credencial de cartão no SchoolPass. **No modo offline**, baixe
  de novo a lista offline e importe na catraca depois de cadastrar pessoas novas.
- Quem é desativado ou vence a validade é apagado do terminal na sincronização seguinte.

### ⚠️ Validar na instalação
Com uma pessoa de teste, olhe na tela **Ao vivo** qual número chega quando o rosto é reconhecido. Ele deve ser
igual ao cartão mostrado em **Pessoas** do terminal. Se a placa Henry mostrar outro número (por exemplo, só os
últimos 5 dígitos, ou com código de facilidade na frente), ajuste o formato Wiegand na placa/no terminal ou
avise para adaptarmos a conversão em `src/facial/sincronizacao.ts`.

### Integração alternativa pela rede
Um terminal que não tenha Wiegand pode chamar o SchoolPass, que libera a Lumen remotamente (só no modo
online). Defina `FACIAL_CHAVE` no `.env`, cadastre na pessoa uma credencial **Facial** e chame:

```http
POST /api/facial/reconhecimento
x-chave-facial: <FACIAL_CHAVE>
Content-Type: application/json

{ "catraca_id": 1, "id_facial": "face-123", "sentido": "entrada" }
```

## API

Todas as rotas `/api/*` exigem `Authorization: Bearer <ADMIN_TOKEN>`.

| Rota | Uso |
|---|---|
| `GET /api/status` | Catracas, conexões e fila de envio ao schoollsys |
| `POST /api/schoollsys/enviar` | Envia agora as passagens pendentes ao schoollsys |
| `GET/POST/PUT/DELETE /api/turmas`, `PUT /api/turmas/:id/horarios` | Turmas e horários |
| `GET/POST/PUT/DELETE /api/pessoas`, `POST /api/pessoas/:id/credenciais`, `POST /api/pessoas/:id/responsaveis` | Cadastros |
| `GET/POST/PUT/DELETE /api/catracas`, `POST /api/catracas/:id/liberar`, `POST /api/catracas/:id/relogio` | Catracas |
| `GET /api/eventos`, `GET /api/eventos/ao-vivo` (SSE) | Passagens |
| `GET /api/relatorios/dia`, `GET /api/relatorios/periodo` (`&formato=csv`) | Frequência |
| `GET /api/offline/lista.csv` | Lista de autorizados |
| `GET/POST/DELETE /api/dias-sem-aula` | Calendário |
| `GET/PUT/DELETE /api/pessoas/:id/foto` (`image/jpeg`) | Foto do rosto |
| `GET/POST/PUT/DELETE /api/terminais-faciais`, `POST …/:id/testar`, `…/:id/sincronizar`, `…/:id/wiegand`, `GET …/:id/pessoas` | Terminais faciais Hikvision |

## Estrutura

```
src/
  henry/        protocolo TCP, conexão com reconexão, códigos, modo offline
  acesso/       regras de acesso e central que liga catracas, regras e avisos
  notificacao/  canais (WhatsApp, webhook, console) e fila de envio
  relatorios/   frequência diária e por período
  facial/       cliente ISAPI Hikvision (Digest), fotos e sincronização dos terminais faciais
  api/          rotas do painel
  sim/          simulador de catraca Lumen
public/         painel web
design-system/  design system do painel (gerado com ui-ux-pro-max-skill)
test/           testes (protocolo, regras, integração com o simulador, terminal Hikvision falso)
```
