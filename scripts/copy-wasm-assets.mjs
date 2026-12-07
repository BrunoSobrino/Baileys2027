#!/usr/bin/env node
/**
 * copy-wasm-assets.mjs — Baileys2027
 *
 * Copia los assets de VoIP (whatsapp.wasm, loader.js, worker-modules.js)
 * desde `src/assets/wasm/` a `lib/assets/wasm/` después del build.
 *
 * Por qué existe: `tsc` compila solo TypeScript y `tsc-esm-fix` solo reescribe
 * los `.js` emitidos; ninguno copia los archivos binarios/JS estáticos de
 * `src/assets/wasm/`. Sin esta copia, el paquete publicado no trae los
 * assets y `WasmEngine.initialize()` falla con
 * "WhatsApp VoIP WASM not found at .../lib/assets/wasm/whatsapp.wasm".
 * El campo `files` de package.json ya publica `lib/**`, así que basta con
 * que los archivos estén en `lib/` al empaquetar/instalar.
 *
 * Uso:
 *   node ./scripts/copy-wasm-assets.mjs        (desde cualquier cwd)
 * Integrado al build: se encadena al final del script `build` de
 * package.json con `&& node ./scripts/copy-wasm-assets.mjs`, de modo que
 * corre tanto con `npm run build` como con `yarn build`, y por tanto
 * también bajo `prepare` (instalación desde git) y `prepack` (publicación).
 *
 * - Resuelve las rutas desde su propia ubicación (import.meta.url), no
 *   desde process.cwd(): funciona desde cualquier directorio.
 * - Idempotente: se puede correr las veces que se quiera; fs.cpSync con
 *   { force: true } sobrescribe los archivos ya copiados.
 * - Falla (exit 1) si falta el directorio origen o alguno de los 3
 *   archivos esperados, y verifica tamaño origen = tamaño destino.
 * - Multiplataforma: solo APIs de Node (fs.cpSync, Node >= 16.7;
 *   el repo exige Node >= 20).
 */

import { cpSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const EXPECTED_FILES = ['whatsapp.wasm', 'loader.js', 'worker-modules.js']

// Raíz del repo = directorio padre de `scripts/` (donde vive este archivo).
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const srcDir = join(repoRoot, 'src', 'assets', 'wasm')
const destDir = join(repoRoot, 'lib', 'assets', 'wasm')

function fail(message) {
	console.error(`[copy-wasm-assets] ERROR: ${message}`)
	process.exit(1)
}

if (!existsSync(srcDir)) {
	fail(`source dir not found: ${srcDir}`)
}

for (const file of EXPECTED_FILES) {
	if (!existsSync(join(srcDir, file))) {
		fail(`missing source file: ${join(srcDir, file)}`)
	}
}

mkdirSync(destDir, { recursive: true })
cpSync(srcDir, destDir, { recursive: true, force: true })

for (const file of EXPECTED_FILES) {
	const src = join(srcDir, file)
	const dest = join(destDir, file)
	if (!existsSync(dest)) {
		fail(`copy failed, missing in destination: ${dest}`)
	}
	const srcSize = statSync(src).size
	const destSize = statSync(dest).size
	if (srcSize !== destSize) {
		fail(`size mismatch for ${file}: src ${srcSize} bytes, dest ${destSize} bytes`)
	}
	console.log(`[copy-wasm-assets] copied ${file} (${destSize} bytes)`)
}

console.log(`[copy-wasm-assets] OK: ${srcDir} -> ${destDir}`)
