/** Fotos de rosto das pessoas, guardadas como JPEG em config.facial.pastaFotos/<id>.jpg */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';

/** Limite aceito pelos terminais Hikvision para a foto de rosto. */
export const TAMANHO_MAXIMO_FOTO = 200 * 1024;

export class FotoInvalida extends Error {}

const arquivo = (pessoaId: number) => join(config.facial.pastaFotos, `${pessoaId}.jpg`);
export const hashFoto = (jpeg: Buffer) => createHash('sha1').update(jpeg).digest('hex');

export function validarJpeg(jpeg: Buffer): void {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new FotoInvalida('a foto precisa ser JPEG');
  if (jpeg.length > TAMANHO_MAXIMO_FOTO) {
    throw new FotoInvalida(`foto com ${Math.round(jpeg.length / 1024)} KB; o terminal aceita até ${TAMANHO_MAXIMO_FOTO / 1024} KB`);
  }
}

export function salvarFoto(pessoaId: number, jpeg: Buffer): string {
  validarJpeg(jpeg);
  mkdirSync(config.facial.pastaFotos, { recursive: true });
  writeFileSync(arquivo(pessoaId), jpeg);
  return hashFoto(jpeg);
}

export function lerFoto(pessoaId: number): { jpeg: Buffer; hash: string } | null {
  const a = arquivo(pessoaId);
  if (!existsSync(a)) return null;
  const jpeg = readFileSync(a);
  return { jpeg, hash: hashFoto(jpeg) };
}

export function apagarFoto(pessoaId: number): void {
  rmSync(arquivo(pessoaId), { force: true });
}
